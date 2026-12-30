// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { endpointIdFailure } from './preflight-endpoint-ids.js';
import { inVerifiedAccount, topLevelStackNodes } from './sandbox.js';

const REGION = 'us-east-1';
const ACCOUNT = '111122223333';
const OLD_S3 = 'VpcGwcomamazonawsTokenAWSRegion13s3';
const OLD_LOGS = 'VpcIfTokenTOKEN223TokenTOKEN222logsTokenTOKEN224';

const TABLES: unknown = [
	{ Ref: 'VpcPrivateSubnet1RouteTableB2C5B500' },
	{ Ref: 'VpcPrivateSubnet2RouteTableA678073B' },
];

type Resources = Record<string, object>;

/** An endpoint as CDK renders it: a stack without `env` joins the Region into the service name. */
const endpoint = (path: string, service: string, vpc: unknown = { Ref: 'Vpc8378EB38' }, joined = true) => ({
	Type: 'AWS::EC2::VPCEndpoint',
	Properties: {
		ServiceName: joined
			? { 'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, `.${service}`]] }
			: `com.amazonaws.${REGION}.${service}`,
		VpcId: vpc,
		...(service === 's3' ? { RouteTableIds: TABLES } : { PrivateDnsEnabled: true }),
	},
	Metadata: { 'aws:cdk:path': `${path}/Resource` },
});
const nestedStack = (file: string) => ({
	Type: 'AWS::CloudFormation::Stack',
	Metadata: { 'aws:asset:path': file },
});

const NEW: Resources = {
	VpcGws34BFD4ACE: endpoint('app/VpcGws3', 's3'),
	VpcIflogsC41AB1CD: endpoint('app/VpcIflogs', 'logs'),
};
const OLD: Resources = {
	VpcGwOld1: endpoint(`app/${OLD_S3}`, 's3'),
	VpcIfOld1: endpoint(`app/${OLD_LOGS}`, 'logs'),
};

/** A deployed stack by name or ARN. An `Error` is what reading it answers. */
type Deployed = Record<string, { resources: Resources; status?: string; nested?: Record<string, string> } | Error>;

describe('endpointIdFailure', () => {
	let dir: string;
	let reads: string[];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'blocks-endpoint-ids-'));
		reads = [];
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function check(
		stacks: Record<string, Resources>,
		deployed: Deployed,
		{ files = {}, account = 'unknown-account' }: { files?: Record<string, Resources>; account?: string } = {},
	): Promise<string | undefined> {
		const artifacts: Record<string, object> = {};
		for (const [name, resources] of Object.entries(stacks)) {
			files[`${name}.template.json`] = resources;
			artifacts[name] = {
				type: 'aws:cloudformation:stack',
				environment: `aws://${account}/unknown-region`,
				properties: { templateFile: `${name}.template.json` },
			};
		}
		writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ artifacts }));
		for (const [file, Resources] of Object.entries(files))
			writeFileSync(join(dir, file), JSON.stringify({ Resources }));
		const send = async (command: {
			constructor: { name: string };
			input: { StackName: string; LogicalResourceId?: string };
		}) => {
			const { StackName, LogicalResourceId } = command.input;
			reads.push(StackName);
			const stack = deployed[StackName] ?? new Error(`Stack with id ${StackName} does not exist`);
			if (stack instanceof Error) throw stack;
			switch (command.constructor.name) {
				case 'DescribeStacksCommand':
					return { Stacks: [{ StackStatus: stack.status ?? 'UPDATE_ROLLBACK_COMPLETE' }] };
				case 'GetTemplateCommand':
					return { TemplateBody: JSON.stringify({ Resources: stack.resources }) };
				default:
					return { StackResourceDetail: { PhysicalResourceId: stack.nested?.[LogicalResourceId ?? ''] } };
			}
		};
		return endpointIdFailure({
			assemblyDir: dir,
			stacks: topLevelStackNodes(dir).filter((stack) => inVerifiedAccount(stack, ACCOUNT)),
			clients: async () => ({
				region: REGION,
				cfnFor: () => ({ send }) as unknown as CloudFormationClient,
				destroy: () => {},
			}),
		});
	}

	/** The table of the message, evaluated as the app would. */
	function table(message: string | undefined): Record<string, Record<string, string>> {
		assert.ok(message, 'the deploy stops');
		return new Function(`return {${message.split('\n\n')[1]}}`)();
	}

	it('stops with the entries that keep the deployed ids, and not once they are applied', async () => {
		const message = await check({ app: NEW }, { app: { resources: OLD } });
		assert.deepEqual(table(message), { app: { VpcGws3: 'VpcGwOld1', VpcIflogs: 'VpcIfOld1' } });
		assert.match(message ?? '', /overrideLogicalId/);
		assert.match(message ?? '', /VPC\.md#keep-the-endpoint-ids-of-a-deployed-stack/);

		const applied = { VpcGwOld1: NEW.VpcGws34BFD4ACE, VpcIfOld1: NEW.VpcIflogsC41AB1CD };
		assert.equal(await check({ app: applied }, { app: { resources: OLD } }), undefined);
	});

	it('names only the endpoint that is not pinned yet', async () => {
		const partly = { VpcGwOld1: NEW.VpcGws34BFD4ACE, VpcIflogsC41AB1CD: NEW.VpcIflogsC41AB1CD };
		assert.deepEqual(table(await check({ app: partly }, { app: { resources: OLD } })), {
			app: { VpcIflogs: 'VpcIfOld1' },
		});
	});

	it('recognizes the endpoint when only one of the templates has the Region resolved', async () => {
		const resolved = { VpcGws34BFD4ACE: endpoint('app/VpcGws3', 's3', undefined, false) };
		assert.deepEqual(table(await check({ app: resolved }, { app: { resources: OLD } })), {
			app: { VpcGws3: 'VpcGwOld1' },
		});
	});

	it('checks every stack, and goes on after one it cannot read', async () => {
		const message = await check(
			{ denied: NEW, one: NEW, two: NEW },
			{
				denied: Object.assign(new Error('not authorized'), { name: 'AccessDenied' }),
				one: { resources: OLD },
				two: { resources: { ...OLD, VpcGwOld1: {}, VpcGwOld2: OLD.VpcGwOld1 } },
			},
		);
		assert.deepEqual(table(message), {
			one: { VpcGws3: 'VpcGwOld1', VpcIflogs: 'VpcIfOld1' },
			two: { VpcGws3: 'VpcGwOld2', VpcIflogs: 'VpcIfOld1' },
		});
	});

	it('finds an endpoint in a nested stack, under the name of the top-level stack', async () => {
		const arn = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/app-Backend-1ABC/0a1b`;
		const message = await check(
			{ app: { Backend: nestedStack('backend.nested.template.json') } },
			{
				app: { resources: { Backend: nestedStack('old.json') }, nested: { Backend: arn } },
				[arn]: { resources: { VpcGwOld1: endpoint(`app/Backend/blocks/${OLD_S3}`, 's3') } },
			},
			{ files: { 'backend.nested.template.json': { VpcGwNew: endpoint('app/Backend/blocks/VpcGws3', 's3') } } },
		);
		assert.deepEqual(table(message), { app: { VpcGws3: 'VpcGwOld1' } });
	});

	it('tells the endpoints of several backends apart by their construct path', async () => {
		const vpc = (name: string) => ({ Ref: `${name}Vpc` });
		const message = await check(
			{
				app: {
					OrdersNew: endpoint('app/Orders/VpcGws3', 's3', vpc('Orders')),
					UsersSame: endpoint('app/Users/VpcGws3', 's3', vpc('Users')),
				},
			},
			{
				app: {
					resources: {
						UsersSame: endpoint(`app/Users/${OLD_S3}`, 's3', vpc('Users')),
						OrdersOld: endpoint(`app/Orders/${OLD_S3}`, 's3', vpc('Orders')),
					},
				},
			},
		);
		assert.deepEqual(table(message), { 'app/app/Orders': { VpcGws3: 'OrdersOld' } });
	});

	const vpc = (properties: object) => ({ Vpc8378EB38: { Type: 'AWS::EC2::VPC', Properties: properties } });
	const CIDR = { CidrBlock: '10.0.0.0/16', InstanceTenancy: 'default' };
	const replaced: Array<[change: string, before: object, after: object]> = [
		['CidrBlock', CIDR, { ...CIDR, CidrBlock: '10.1.0.0/16' }],
		['Ipv4IpamPoolId', { Ipv4IpamPoolId: 'pool-1' }, { Ipv4IpamPoolId: 'pool-2' }],
		['Ipv4NetmaskLength', { Ipv4NetmaskLength: 16 }, { Ipv4NetmaskLength: 20 }],
		['VpcEncryptionControl', CIDR, { ...CIDR, VpcEncryptionControl: { Mode: 'monitor' } }],
		['tenancy to dedicated', { CidrBlock: '10.0.0.0/16' }, { ...CIDR, InstanceTenancy: 'dedicated' }],
	];
	const kept: Array<[change: string, before: object, after: object]> = [
		['Tags', CIDR, { ...CIDR, Tags: [{ Key: 'team', Value: 'a' }] }],
		['EnableDnsHostnames', CIDR, { ...CIDR, EnableDnsHostnames: true }],
		['tenancy to default', { ...CIDR, InstanceTenancy: 'dedicated' }, { CidrBlock: '10.0.0.0/16' }],
	];

	for (const [change, before, after] of replaced) {
		it(`does not stop when the deploy replaces the VPC under its logical id (${change})`, async () => {
			const deployed = { app: { resources: { ...OLD, ...vpc(before) } } };
			assert.equal(await check({ app: { ...NEW, ...vpc(after) } }, deployed), undefined);
			assert.deepEqual(reads, ['app', 'app']);
		});
	}

	for (const [change, before, after] of kept) {
		it(`stops when the VPC changes and is kept (${change})`, async () => {
			const deployed = { app: { resources: { ...OLD, ...vpc(before) } } };
			assert.deepEqual(table(await check({ app: { ...NEW, ...vpc(after) } }, deployed)), {
				app: { VpcGws3: 'VpcGwOld1', VpcIflogs: 'VpcIfOld1' },
			});
		});
	}

	/** The check of one endpoint whose `property` is `before` in the deployed stack and `after` in the new template. */
	const checkProperty = (id: string, service: string, property: string, before: unknown, after: unknown) => {
		const withValue = (path: string, value: unknown) => {
			const base = endpoint(path, service);
			return { ...base, Properties: { ...base.Properties, [property]: value } };
		};
		return check(
			{ app: { New: withValue(`app/${id}`, after) } },
			{ app: { resources: { Old: withValue(`app/${id === 'VpcGws3' ? OLD_S3 : OLD_LOGS}`, before) } } },
		);
	};

	it('stops for a gateway endpoint only when both have a route table in common', async () => {
		const [a, b, c] = ['A', 'B', 'C'].map((Ref) => ({ Ref }));
		const list = { 'Fn::Split': [',', { 'Fn::ImportValue': 'tables' }] };
		const gateway = (before: unknown, after: unknown) =>
			checkProperty('VpcGws3', 's3', 'RouteTableIds', before, after);
		for (const [before, after] of [
			[[a, b], [c]],
			[['rtb-1'], ['rtb-2']],
			[list, [a]],
			[undefined, undefined],
		]) {
			assert.equal(await gateway(before, after), undefined, JSON.stringify([before, after]));
		}
		for (const [before, after] of [
			[
				[a, b],
				[c, b],
			],
			[['rtb-1'], ['rtb-2', 'rtb-1']],
			[list, list],
		]) {
			assert.deepEqual(table(await gateway(before, after)), { app: { VpcGws3: 'Old' } });
		}
	});

	it('stops for an interface endpoint only when both have private DNS', async () => {
		const dns = (before: unknown, after: unknown) =>
			checkProperty('VpcIflogs', 'logs', 'PrivateDnsEnabled', before, after);
		for (const [before, after] of [
			[true, false],
			[false, true],
			[undefined, true],
		]) {
			assert.equal(await dns(before, after), undefined, JSON.stringify([before, after]));
		}
		assert.deepEqual(table(await dns(true, true)), { app: { VpcIflogs: 'Old' } });
	});

	it('follows a VPC that parent stacks pass to a nested stack as a parameter', async () => {
		const passes = (file: string, ref: string) => ({
			...nestedStack(file),
			Properties: { Parameters: { VpcParam: { Ref: ref } } },
		});
		const inner = (id: string, constructId: string) => ({
			[id]: endpoint(`app/Outer/Inner/${constructId}`, 's3', { Ref: 'VpcParam' }),
		});
		const nestedCheck = (after: object) =>
			check(
				{ app: { ...vpc(after), Outer: passes('outer.json', 'Vpc8378EB38') } },
				{
					app: {
						resources: { ...vpc(CIDR), Outer: passes('old-outer.json', 'Vpc8378EB38') },
						nested: { Outer: 'outer' },
					},
					outer: { resources: { Inner: passes('old-inner.json', 'VpcParam') }, nested: { Inner: 'inner' } },
					inner: { resources: inner('VpcGwOld1', OLD_S3) },
				},
				{
					files: {
						'outer.json': { Inner: passes('inner.json', 'VpcParam') },
						'inner.json': inner('New', 'VpcGws3'),
					},
				},
			);
		assert.equal(await nestedCheck({ ...CIDR, CidrBlock: '10.1.0.0/16' }), undefined);
		assert.equal(reads.at(-1), 'inner');
		assert.deepEqual(table(await nestedCheck({ ...CIDR, Tags: [] })), { app: { VpcGws3: 'VpcGwOld1' } });
	});

	it("does not stop for a deployed endpoint that is the app's own, in another VPC, or of another service", async () => {
		const others = {
			Own: endpoint('app/MyS3', 's3'),
			OwnWithPrefix: endpoint('app/VpcGwShared', 's3'),
			OtherVpc: endpoint(`app/${OLD_S3}`, 's3', 'vpc-other'),
			OtherService: endpoint('app/VpcIfssm', 'ssm'),
			NoPath: { ...endpoint('', 's3'), Metadata: undefined },
		};
		assert.equal(await check({ app: NEW }, { app: { resources: others } }), undefined);
		assert.deepEqual(reads, ['app', 'app']);
	});

	it('reads no stack when the app has no endpoints', async () => {
		assert.equal(
			await check({ app: { Topic: { Type: 'AWS::SNS::Topic' } } }, { app: { resources: OLD } }),
			undefined,
		);
		assert.deepEqual(reads, []);
	});

	it('does not stop for a new stack, or one whose first create failed', async () => {
		assert.equal(await check({ app: NEW }, {}), undefined);
		for (const status of ['ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'REVIEW_IN_PROGRESS']) {
			assert.equal(await check({ app: NEW }, { app: { resources: OLD, status } }), undefined, status);
		}
	});

	it('does not stop for a stack it cannot read, and reads none in another account', async () => {
		const denied = Object.assign(new Error('not authorized'), { name: 'AccessDenied' });
		assert.equal(await check({ app: NEW }, { app: denied }), undefined);
		reads = [];
		assert.equal(await check({ app: NEW }, { app: { resources: OLD } }, { account: '444455556666' }), undefined);
		assert.deepEqual(reads, []);
	});
});
