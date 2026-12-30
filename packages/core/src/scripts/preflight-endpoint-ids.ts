// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { FailedCreateClients } from './failed-create.js';
import { log } from './log.js';
import type { AssemblyStackNode } from './sandbox.js';

/**
 * Pre-deploy check of the logical ids of the VPC endpoints that CDK Blocks
 * provisions (`finalizeVpc` in `cdk/vpc.ts`). For internal use only.
 *
 * When such an endpoint has another logical id than in the deployed stack,
 * CloudFormation creates the new endpoint while the old one still exists, and
 * the update fails with a route or a private DNS conflict that names neither
 * the cause nor the fix. Comparing the templates first gives the ids to keep.
 *
 * Only the same endpoint under another id, where the two would conflict, stops
 * the deploy. Everything else, a stack that can't be read included, is
 * inconclusive and the deploy continues.
 */

const GUIDE_URL =
	'https://github.com/aws/cdk-blocks/blob/main/packages/blocks/VPC.md#keep-the-endpoint-ids-of-a-deployed-stack';

/** A stack the deploy creates: there is nothing deployed, or CDK deletes the remains of a failed create first. */
const CREATED_ANEW = /^(?:ROLLBACK_(?:COMPLETE|FAILED)|REVIEW_IN_PROGRESS)$/;

interface Template {
	Resources?: Record<
		string,
		{ Type?: string; Properties?: Record<string, unknown>; Metadata?: Record<string, unknown> } | undefined
	>;
}

/** A VPC endpoint whose construct id has the form CDK Blocks gives it. */
interface Endpoint {
	logicalId: string;
	/** The construct path of the stack or backend it belongs to. */
	owner: string;
	constructId: string;
	/**
	 * Equal for the same endpoint of two templates: owner, endpoint type, service
	 * and `VpcId` as written.
	 */
	identity: string;
	properties: Record<string, unknown>;
	/** The VPC it is in, when the template or a parent stack defines it. */
	vpc?: VpcProperties;
}

type VpcProperties = Record<string, unknown>;

/**
 * The VPCs a template can `Ref`: its own, and those its parent stack passes as a
 * parameter (`passed`). Not seen, so that the check still stops although the
 * deploy replaces the VPC: a VPC that a sibling nested stack outputs, and a VPC
 * property (`CidrBlock`) that is a CloudFormation parameter with a new value. For
 * an imported VPC stopping is right: CloudFormation refuses to change an export
 * that is in use.
 */
function vpcsInScope(template: Template, passed: ReadonlyMap<string, VpcProperties>): Map<string, VpcProperties> {
	const vpcs = new Map(passed);
	for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
		if (resource?.Type === 'AWS::EC2::VPC') vpcs.set(logicalId, resource.Properties ?? {});
	}
	return vpcs;
}

function referencedVpc(value: unknown, vpcs: ReadonlyMap<string, VpcProperties>): VpcProperties | undefined {
	const ref = (value as { Ref?: unknown } | undefined)?.Ref;
	return typeof ref === 'string' ? vpcs.get(ref) : undefined;
}

/** The VPCs that the nested stack `logicalId` of `template` receives, by parameter name. */
function passedVpcs(
	template: Template,
	logicalId: string,
	vpcs: ReadonlyMap<string, VpcProperties>,
): Map<string, VpcProperties> {
	const passed = new Map<string, VpcProperties>();
	for (const [name, value] of Object.entries(template.Resources?.[logicalId]?.Properties?.Parameters ?? {})) {
		const vpc = referencedVpc(value, vpcs);
		if (vpc) passed.set(name, vpc);
	}
	return passed;
}

/** The properties of `AWS::EC2::VPC` whose every change replaces the VPC. */
const REPLACES_VPC = ['CidrBlock', 'Ipv4IpamPoolId', 'Ipv4NetmaskLength', 'VpcEncryptionControl'];

/**
 * Whether CloudFormation replaces the VPC `deployed` to make it `next`. The new
 * endpoints are then created in the new VPC, where nothing conflicts with them.
 */
function replacesVpc(deployed: VpcProperties | undefined, next: VpcProperties | undefined): boolean {
	if (!deployed || !next) return false;
	if (REPLACES_VPC.some((name) => JSON.stringify(deployed[name]) !== JSON.stringify(next[name]))) return true;
	const { InstanceTenancy: before = 'default' } = deployed;
	const { InstanceTenancy: after = 'default' } = next;
	// `dedicated` to `default` is the one change of tenancy that keeps the VPC.
	return JSON.stringify(before) !== JSON.stringify(after) && !(before === 'dedicated' && after === 'default');
}

/** The route tables of a gateway endpoint, each as it is written in the template. */
function routeTables({ RouteTableIds: ids }: Endpoint['properties']): string[] {
	if (ids === undefined) return [];
	return (Array.isArray(ids) ? ids : [ids]).map((id) => JSON.stringify(id));
}

/**
 * Whether CloudFormation can't create `next` while `deployed`, the same endpoint
 * under another logical id, still exists. A route table takes one gateway
 * endpoint per service, and a VPC one interface endpoint with private DNS.
 */
function conflicts(deployed: Endpoint, next: Endpoint): boolean {
	if (replacesVpc(deployed.vpc, next.vpc)) return false;
	if (next.constructId.startsWith('VpcIf')) {
		return deployed.properties.PrivateDnsEnabled === true && next.properties.PrivateDnsEnabled === true;
	}
	const taken = new Set(routeTables(deployed.properties));
	return routeTables(next.properties).some((id) => taken.has(id));
}

/** The endpoints of a synthesized template, and its nested stacks that have some, by logical id. */
interface EndpointTree {
	endpoints: Endpoint[];
	nested: Array<[logicalId: string, tree: EndpointTree]>;
}

/** A template value as text, with the pseudo parameter `AWS::Region` as `region`. */
function render(value: unknown, region: string | undefined): string {
	if (typeof value === 'string') return value;
	const { Ref: ref, 'Fn::Join': join } = (value ?? {}) as { Ref?: unknown; 'Fn::Join'?: [string, unknown[]] };
	if (ref === 'AWS::Region' && region) return region;
	if (Array.isArray(join) && Array.isArray(join[1])) return join[1].map((part) => render(part, region)).join(join[0]);
	return JSON.stringify(value) ?? '';
}

function blocksEndpoints(
	template: Template,
	region: string | undefined,
	vpcs: ReadonlyMap<string, VpcProperties>,
): Endpoint[] {
	return Object.entries(template.Resources ?? {}).flatMap(([logicalId, resource]) => {
		const path = resource?.Metadata?.['aws:cdk:path'];
		if (resource?.Type !== 'AWS::EC2::VPCEndpoint' || typeof path !== 'string') return [];
		const match = /^(.+)\/((VpcGw|VpcIf)([A-Za-z0-9]+))\/Resource$/.exec(path);
		if (!match) return [];
		const [, owner, constructId, type, key] = match;
		const properties = resource.Properties ?? {};
		const service = render(properties.ServiceName, region);
		// `VpcGws3`, or the form of earlier releases, which holds the text of CDK tokens. Any other id is the app's own.
		if (!key.includes('Token') && !service.replace(/[^a-zA-Z0-9]/g, '').includes(key)) return [];
		const identity = JSON.stringify([owner, type, service, properties.VpcId]);
		return [{ logicalId, owner, constructId, identity, properties, vpc: referencedVpc(properties.VpcId, vpcs) }];
	});
}

function readEndpointTree(
	assemblyDir: string,
	templateFile: string,
	region: string | undefined,
	passed: ReadonlyMap<string, VpcProperties> = new Map(),
): EndpointTree {
	const template: Template = JSON.parse(readFileSync(join(assemblyDir, templateFile), 'utf-8'));
	const vpcs = vpcsInScope(template, passed);
	const nested: EndpointTree['nested'] = [];
	for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
		const file = resource?.Metadata?.['aws:asset:path'];
		if (resource?.Type !== 'AWS::CloudFormation::Stack' || typeof file !== 'string') continue;
		const tree = readEndpointTree(assemblyDir, file, region, passedVpcs(template, logicalId, vpcs));
		if (tree.endpoints.length > 0 || tree.nested.length > 0) nested.push([logicalId, tree]);
	}
	return { endpoints: blocksEndpoints(template, region, vpcs), nested };
}

/** Every endpoint of the tree, those of the nested stacks included. */
function allEndpoints(tree: EndpointTree): Endpoint[] {
	return [...tree.endpoints, ...tree.nested.flatMap(([, nested]) => allEndpoints(nested))];
}

/** An endpoint and the logical id it has in the deployed stack. */
interface ChangedEndpoint {
	endpoint: Endpoint;
	deployedId: string;
}

/**
 * The endpoints of `tree` that the deployed stack `stackName` has under another
 * logical id, added to `changed`. Rejects when the stack can't be read; what a
 * parent stack showed is in `changed` by then.
 */
async function collectChanged(
	cfn: CloudFormationClient,
	stackName: string,
	tree: EndpointTree,
	region: string | undefined,
	changed: ChangedEndpoint[],
	passed: ReadonlyMap<string, VpcProperties> = new Map(),
): Promise<void> {
	// Loaded on demand, like the other SDK clients of the scripts: only a deploy with such endpoints pays for it.
	const { DescribeStackResourceCommand, GetTemplateCommand } = await import('@aws-sdk/client-cloudformation');
	const { TemplateBody } = await cfn.send(
		new GetTemplateCommand({ StackName: stackName, TemplateStage: 'Original' }),
	);
	const deployed: Template = JSON.parse(TemplateBody ?? '{}');
	const vpcs = vpcsInScope(deployed, passed);
	const deployedByIdentity = new Map(blocksEndpoints(deployed, region, vpcs).map((e) => [e.identity, e]));
	for (const endpoint of tree.endpoints) {
		const same = deployedByIdentity.get(endpoint.identity);
		if (!same || same.logicalId === endpoint.logicalId || !conflicts(same, endpoint)) continue;
		changed.push({ endpoint, deployedId: same.logicalId });
	}
	for (const [logicalId, nested] of tree.nested) {
		if (!deployed.Resources?.[logicalId]) continue;
		const { StackResourceDetail } = await cfn.send(
			new DescribeStackResourceCommand({ StackName: stackName, LogicalResourceId: logicalId }),
		);
		const nestedStack = StackResourceDetail?.PhysicalResourceId;
		if (!nestedStack) continue;
		await collectChanged(cfn, nestedStack, nested, region, changed, passedVpcs(deployed, logicalId, vpcs));
	}
}

const quoted = (text: string): string => `'${text.replace(/['\\]/g, '\\$&')}'`;

/** The entries of `changed` for the `deployedEndpointIds` table of VPC.md. */
function tableEntries(stackName: string, tree: EndpointTree, changed: readonly ChangedEndpoint[]): string[] {
	// VPC.md: with several backends under one top-level stack, the key ends with the path of the backend.
	const severalOwners = new Set(allEndpoints(tree).map((endpoint) => endpoint.owner)).size > 1;
	const byKey = new Map<string, string[]>();
	for (const { endpoint, deployedId } of changed) {
		const key = severalOwners ? `${stackName}/${endpoint.owner}` : stackName;
		const lines = byKey.get(key) ?? [];
		lines.push(`    ${endpoint.constructId}: ${quoted(deployedId)},`);
		byKey.set(key, lines);
	}
	return [...byKey].flatMap(([key, lines]) => [`  ${quoted(key)}: {`, ...lines, '  },']);
}

export interface EndpointIdCheckOptions {
	/** The synthesized assembly that is about to be deployed. */
	assemblyDir: string;
	/** Its stacks, in the account the credentials were verified for. */
	stacks: readonly AssemblyStackNode[];
	/** Makes the clients; called only when a stack has endpoints that CDK Blocks provisions. */
	clients: () => Promise<FailedCreateClients>;
	/** How the user runs the deploy, in the message. Default: `npm run deploy`. */
	invocation?: string;
}

/**
 * Resolves to the message for the user, with the entries that keep the deployed
 * ids, when a deployed stack has a Blocks-provisioned endpoint under another
 * logical id than the synthesized one, and to `undefined` otherwise. Never rejects.
 */
export async function endpointIdFailure({
	assemblyDir,
	stacks,
	clients: makeClients,
	invocation = 'npm run deploy',
}: EndpointIdCheckOptions): Promise<string | undefined> {
	let clients: FailedCreateClients | undefined;
	const names: string[] = [];
	const entries: string[] = [];
	try {
		for (const stack of stacks) {
			const { stackName } = stack;
			let tree: EndpointTree | undefined;
			let region = stack.region;
			const changed: ChangedEndpoint[] = [];
			try {
				if (!stack.templateFile) continue;
				tree = readEndpointTree(assemblyDir, stack.templateFile, region);
				if (allEndpoints(tree).length === 0) continue;
				clients ??= await makeClients();
				if (!region && clients.region) {
					region = clients.region;
					tree = readEndpointTree(assemblyDir, stack.templateFile, region);
				}
				const cfn = clients.cfnFor(stack.region);
				const { DescribeStacksCommand } = await import('@aws-sdk/client-cloudformation');
				const status = (await cfn.send(new DescribeStacksCommand({ StackName: stackName }))).Stacks?.[0]
					?.StackStatus;
				if (!status || CREATED_ANEW.test(status)) continue;
				await collectChanged(cfn, stackName, tree, region, changed);
			} catch (error) {
				if (!/does not exist/i.test(error instanceof Error ? error.message : '')) {
					log.detail(
						`   Could not compare the VPC endpoint ids of ${stackName} with the deployed stack; deploying anyway.`,
					);
					log.debugError(error);
				}
			}
			if (!tree || changed.length === 0) continue;
			names.push(stackName);
			entries.push(...tableEntries(stackName, tree, changed));
		}
	} finally {
		clients?.destroy();
	}
	if (entries.length === 0) return undefined;
	return [
		`Nothing was deployed: VPC endpoints that CDK Blocks created in ${names.join(', ')} would get new logical ids.`,
		'  CloudFormation would create each one again while the deployed one still exists, and the deploy would fail.',
		'  To keep the deployed ids, add these entries to `deployedEndpointIds` in cdk-blocks/index.cdk.ts:',
		'',
		...entries,
		'',
		'  If a key is in the table already, add the lines to that key. If the app has no such table yet, add the code',
		'  that applies it with `overrideLogicalId` too, from "Keep the Endpoint IDs of a Deployed Stack":',
		`  ${GUIDE_URL}`,
		`Then re-run \`${invocation}\`.`,
	].join('\n');
}
