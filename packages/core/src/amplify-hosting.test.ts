// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { AmplifyHosting } from './amplify-hosting.js';

let root: string;
before(() => {
	root = fs.mkdtempSync(join(os.tmpdir(), 'amplify-hosting-'));
	fs.writeFileSync(
		join(root, 'amplify.jsonc'),
		'{\n  // the app\n  "name": "my-site",\n  "env": { "production": {}, "preview": {}, },\n}\n',
	);
	fs.writeFileSync(join(root, 'package.json'), '{"name":"site"}');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function synth(
	props: Partial<ConstructorParameters<typeof AmplifyHosting>[2]> = {},
	edit?: (site: AmplifyHosting) => void,
) {
	const app = new cdk.App();
	const stack = new cdk.Stack(app, 'S', { env: { account: '111122223333', region: 'us-east-2' } });
	const site = new AmplifyHosting(stack, 'Hosting', { root, ...props });
	edit?.(site);
	return { site, t: Template.fromStack(stack) };
}

const stackOf = (c: AmplifyHosting) => cdk.Stack.of(c);

/** FileBucket's shape: a construct whose `bucket` is its child `bucket`. */
class LateFileBucket extends Construct {
	readonly bucket: s3.Bucket;
	constructor(scope: Construct, id: string, cors?: s3.CorsRule[]) {
		super(scope, id);
		this.bucket = new s3.Bucket(this, 'bucket', { cors });
	}
}

/** Roles Amplify assumes (the site deploy's Lambdas have their own). */
function amplifyRoles(t: Template) {
	return Object.values(
		t.findResources('AWS::IAM::Role', {
			Properties: {
				AssumeRolePolicyDocument: {
					Statement: [Match.objectLike({ Principal: { Service: 'amplifygen3.amazonaws.com' } })],
				},
			},
		}),
	);
}

describe('AmplifyHosting', () => {
	test('declares the app, both environments and their roles, named from amplify.jsonc', () => {
		const { t } = synth();
		t.hasResource('AWS::AmplifyGen3::App', {
			DeletionPolicy: 'Retain',
			Properties: {
				AppName: 'my-site',
				ProductionEnvironment: Match.objectLike({
					EnvironmentRolePermissionMode: 'FULL',
					EnvironmentRoleArn: Match.anyValue(),
				}),
				PreviewEnvironment: Match.objectLike({ EnvironmentRoleArn: Match.anyValue() }),
			},
		});
		const roles = t.findResources('AWS::IAM::Role', {
			Properties: {
				AssumeRolePolicyDocument: {
					Statement: [Match.objectLike({ Principal: { Service: 'amplifygen3.amazonaws.com' } })],
				},
			},
		});
		assert.strictEqual(Object.keys(roles).length, 2);
	});

	test('only the deployed environment declares variables, so the other keeps the ones set with the CLI', () => {
		const { t } = synth({ variables: { FEATURE: 'on' } }, (site) => site.addVariable('LATE', 'yes'));
		const app = Object.values(t.findResources('AWS::AmplifyGen3::App'))[0] as {
			Properties: Record<string, { EnvironmentVariables?: { Key: string }[] }>;
		};
		assert.deepStrictEqual(
			app.Properties.ProductionEnvironment.EnvironmentVariables?.map((v) => v.Key),
			['BLOCKS_PLATFORM_ENV', 'FEATURE', 'LATE'],
		);
		assert.strictEqual(app.Properties.PreviewEnvironment.EnvironmentVariables, undefined);
		// The late variable also reaches the site deploy, so it triggers a redeploy.
		const cr = Object.values(t.findResources('Custom::AmplifySiteDeploy'))[0] as {
			Properties: { Variables: unknown };
		};
		assert.match(JSON.stringify(cr.Properties.Variables), /LATE/);
	});

	test('deploys the site with a custom resource that waits for the app and fails on deployments made outside the stack', () => {
		const { t } = synth();
		const crs = t.findResources('Custom::AmplifySiteDeploy');
		const [cr] = Object.values(crs) as { DependsOn?: string[]; Properties: Record<string, unknown> }[];
		assert.ok(cr, 'a site deploy resource');
		assert.strictEqual(cr.Properties.AppName, 'my-site');
		assert.strictEqual(cr.Properties.EnvironmentName, 'production');
		assert.strictEqual(cr.Properties.OnExternalDeployment, 'fail');
		const appId = Object.keys(t.findResources('AWS::AmplifyGen3::App'))[0];
		assert.ok(cr.DependsOn?.includes(appId), `depends on the app: ${cr.DependsOn}`);
	});

	test('onExternalDeployment, environment and permission mode are passed through', () => {
		const { t } = synth({ onExternalDeployment: 'deploy', permissionMode: 'SCOPED' });
		t.hasResourceProperties('Custom::AmplifySiteDeploy', {
			OnExternalDeployment: 'deploy',
			EnvironmentName: 'production',
		});
		t.hasResourceProperties('AWS::AmplifyGen3::App', {
			PreviewEnvironment: Match.objectLike({ EnvironmentRolePermissionMode: 'SCOPED' }),
		});
	});

	test('the production stack owns the app; the preview role has a fixed name so the preview stack can find it', () => {
		const { t } = synth();
		t.hasResourceProperties('AWS::IAM::Role', { RoleName: 'my-site-preview-us-east-2' });
		t.resourceCountIs('AWS::AmplifyGen3::Environment', 0);
	});

	test('a preview stack declares nothing on the app, and grants go to the preview role by name', () => {
		const { site, t } = synth({ environment: 'preview' });
		t.resourceCountIs('AWS::AmplifyGen3::App', 0);
		t.resourceCountIs('AWS::AmplifyGen3::Environment', 0);
		assert.strictEqual(amplifyRoles(t).length, 0, 'no Amplify role: the production stack owns it');
		assert.strictEqual(site.role.roleName, 'my-site-preview-us-east-2');
		t.hasResourceProperties('Custom::AmplifySiteDeploy', { AppName: 'my-site', EnvironmentName: 'preview' });
	});

	test('a custom environment is its own Environment resource, with its own role and variables', () => {
		const { t } = synth({ environment: 'staging', variables: { FEATURE: 'on' } });
		t.resourceCountIs('AWS::AmplifyGen3::App', 0);
		const envs = t.findResources('AWS::AmplifyGen3::Environment');
		const [env] = Object.values(envs) as {
			DeletionPolicy?: string;
			Properties: {
				AppName: string;
				EnvironmentName: string;
				EnvironmentVariables: { Key: string; Value: unknown }[];
			};
		}[];
		assert.strictEqual(env.DeletionPolicy, 'Retain');
		assert.strictEqual(env.Properties.AppName, 'my-site');
		assert.strictEqual(env.Properties.EnvironmentName, 'staging');
		assert.deepStrictEqual(
			env.Properties.EnvironmentVariables.map((v) => [v.Key, v.Value]),
			[
				['BLOCKS_PLATFORM_ENV', 'staging'],
				['FEATURE', 'on'],
			],
		);
		const roles = amplifyRoles(t);
		assert.strictEqual(roles.length, 1);
		assert.match(JSON.stringify(roles[0]), /app\/my-site\/environment\/staging/);
		const cr = Object.values(t.findResources('Custom::AmplifySiteDeploy'))[0] as { DependsOn?: string[] };
		assert.ok(cr.DependsOn?.includes(Object.keys(envs)[0]), 'the site deploy waits for the environment');
	});

	test("the environment roles are kept with the app, and the URL output is named like Hosting's", () => {
		const { t } = synth();
		const roles = t.findResources('AWS::IAM::Role', {
			Properties: {
				AssumeRolePolicyDocument: {
					Statement: [Match.objectLike({ Principal: { Service: 'amplifygen3.amazonaws.com' } })],
				},
			},
		});
		for (const r of Object.values(roles))
			assert.strictEqual((r as { DeletionPolicy?: string }).DeletionPolicy, 'Retain');
		assert.ok(
			Object.keys(t.findOutputs('*')).some((k) => /HostingUrl/.test(k)),
			'the deploy and sandbox scripts find the site URL by /HostingUrl/',
		);
		const destroyed = synth({ removalPolicy: cdk.RemovalPolicy.DESTROY }).t;
		const destroyedRoles = Object.values(destroyed.findResources('AWS::IAM::Role')) as {
			DeletionPolicy?: string;
		}[];
		assert.ok(destroyedRoles.every((r) => r.DeletionPolicy !== 'Retain'));
	});

	test('two AmplifyHosting in one stack synthesize (their outputs are scoped to each)', () => {
		assert.doesNotThrow(() =>
			synth({}, (site) => new AmplifyHosting(cdk.Stack.of(site), 'Second', { root, appName: 'other-site' })),
		);
	});

	test('BLOCKS_API_URL comes from the API, preferring its public URL', () => {
		const vars = (api: { apiUrl: string; publicApiUrl?: string }) => {
			const app = Object.values(synth({ api }).t.findResources('AWS::AmplifyGen3::App'))[0] as {
				Properties: { ProductionEnvironment: { EnvironmentVariables: { Key: string; Value: string }[] } };
			};
			return app.Properties.ProductionEnvironment.EnvironmentVariables.find((v) => v.Key === 'BLOCKS_API_URL')
				?.Value;
		};
		assert.strictEqual(vars({ apiUrl: 'https://a.example/cdk-blocks/api' }), 'https://a.example/cdk-blocks/api');
		assert.strictEqual(
			vars({ apiUrl: 'https://a.example/cdk-blocks/api', publicApiUrl: 'https://api.example/cdk-blocks/api' }),
			'https://api.example/cdk-blocks/api',
		);
	});

	test("the site's URL becomes the API's public origin only when the site rewrites /cdk-blocks/* to it", () => {
		const calls: string[] = [];
		const api = { apiUrl: 'https://a.example/cdk-blocks/api', publishPublicOrigin: () => calls.push('publish') };
		synth({ api });
		assert.deepStrictEqual(calls, [], 'no next.config: the API keeps its own origin');
		fs.writeFileSync(join(root, 'next.config.mjs'), 'export default withBlocks({})');
		try {
			synth({ api });
			assert.deepStrictEqual(calls, ['publish']);
			synth({ api, sameOriginApi: false });
			assert.deepStrictEqual(calls, ['publish'], 'the prop overrides the detection');
			fs.writeFileSync(join(root, 'next.config.mjs'), '// TODO: use withBlocks later\nexport default {}');
			synth({ api });
			assert.deepStrictEqual(calls, ['publish'], 'a mention in a comment is not a rewrite');
			fs.writeFileSync(
				join(root, 'next.config.mjs'),
				"export default { rewrites: async () => [{ source: '/cdk-blocks/:path*', destination: 'x' }] }",
			);
			synth({ api });
			assert.deepStrictEqual(calls, ['publish', 'publish'], 'a direct rewrite counts');
		} finally {
			fs.rmSync(join(root, 'next.config.mjs'));
		}
	});

	test("variables stay per environment: production declares its own, the preview stack sets only preview's", () => {
		const prod = synth({ variables: { FEATURE: 'prod' } }).t;
		const app = Object.values(prod.findResources('AWS::AmplifyGen3::App'))[0] as {
			Properties: Record<string, { EnvironmentVariables?: unknown }>;
		};
		assert.ok(app.Properties.ProductionEnvironment.EnvironmentVariables, 'production declares its variables');
		assert.strictEqual(
			app.Properties.PreviewEnvironment.EnvironmentVariables,
			undefined,
			'preview is left to its stack',
		);
		const prodDeploy = Object.values(prod.findResources('Custom::AmplifySiteDeploy'))[0] as {
			Properties: Record<string, unknown>;
		};
		assert.strictEqual(prodDeploy.Properties.ManageVariables, undefined);

		const preview = synth({ environment: 'preview', variables: { FEATURE: 'preview' } }).t;
		const deploy = Object.values(preview.findResources('Custom::AmplifySiteDeploy'))[0] as {
			Properties: Record<string, unknown>;
		};
		assert.strictEqual(deploy.Properties.ManageVariables, 'true');
		assert.strictEqual(deploy.Properties.EnvironmentName, 'preview');
		assert.match(JSON.stringify(deploy.Properties.Variables), /BLOCKS_PLATFORM_ENV.*preview/);
		assert.match(JSON.stringify(deploy.Properties.Variables), /FEATURE.*preview/);
		// The Lambda may write variables only on preview.
		const policies = JSON.stringify(preview.findResources('AWS::IAM::Policy'));
		assert.match(policies, /amplifygen3:PutEnvironmentVariables/);
		assert.match(policies, /environment\/preview/);
		assert.doesNotMatch(policies, /environment\/production/);
	});

	test('an existing app: the stack declares nothing on the app and sets its environment\'s variables itself', () => {
		const { site, t } = synth({ existingApp: true, variables: { FEATURE: 'on' } });
		t.resourceCountIs('AWS::AmplifyGen3::App', 0);
		t.resourceCountIs('AWS::AmplifyGen3::Environment', 0);
		assert.strictEqual(amplifyRoles(t).length, 0, 'the app keeps the roles it was created with');
		const deploy = Object.values(t.findResources('Custom::AmplifySiteDeploy'))[0] as {
			Properties: Record<string, unknown>;
		};
		assert.strictEqual(deploy.Properties.EnvironmentName, 'production');
		assert.strictEqual(deploy.Properties.ManageVariables, 'true');
		assert.strictEqual(deploy.Properties.ExistingApp, 'true');
		assert.match(JSON.stringify(deploy.Properties.Variables), /FEATURE/);
		const policies = JSON.stringify(t.findResources('AWS::IAM::Policy'));
		assert.match(policies, /amplifygen3:PutEnvironmentVariables/);
		assert.match(policies, /app\/my-site\/environment\/production/);
		// The role is the environment's own, read from Amplify, and grants don't change it.
		assert.match(JSON.stringify(stackOf(site).resolve(site.role.roleArn)), /RoleArn/);
		site.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['sqs:SendMessage'], resources: ['*'] }));
		assert.doesNotMatch(JSON.stringify(Template.fromStack(stackOf(site)).findResources('AWS::IAM::Policy')), /sqs:SendMessage/);
	});

	test('an existing app works for preview too, with no role lookup by name', () => {
		const { site, t } = synth({ existingApp: true, environment: 'preview' });
		t.resourceCountIs('AWS::AmplifyGen3::App', 0);
		t.hasResourceProperties('Custom::AmplifySiteDeploy', { EnvironmentName: 'preview', ExistingApp: 'true', ManageVariables: 'true' });
		assert.doesNotMatch(JSON.stringify(stackOf(site).resolve(site.role.roleArn)), /my-site-preview/);
	});

	test("FileBuckets get the site's origins after the site deploy, beside their own rules, and wrapped buckets don't", () => {
		const app = new cdk.App();
		const stack = new cdk.Stack(app, 'S', { env: { account: '111122223333', region: 'us-east-2' } });
		/** FileBucket's shape: a construct whose `bucket` is its child `bucket`. */
		class FakeFileBucket extends Construct {
			readonly bucket: s3.IBucket;
			constructor(scope: Construct, id: string, opts: { existing?: string; cors?: s3.CorsRule[] } = {}) {
				super(scope, id);
				this.bucket = opts.existing
					? s3.Bucket.fromBucketName(this, 'bucket', opts.existing)
					: new s3.Bucket(this, 'bucket', { cors: opts.cors });
			}
		}
		const uploads = new FakeFileBucket(stack, 'uploads');
		new FakeFileBucket(stack, 'docs', { cors: [{ allowedOrigins: ['https://shop.example.com'], allowedMethods: [s3.HttpMethods.GET] }] });
		new FakeFileBucket(stack, 'wrapped', { existing: 'someone-elses-bucket' });
		new s3.Bucket(stack, 'unrelated');
		const site = new AmplifyHosting(stack, 'Hosting', { root });
		const t = Template.fromStack(stack);
		const [cors] = Object.values(t.findResources('Custom::AmplifyBucketCors')) as {
			Properties: Record<string, unknown>;
			DependsOn: string[];
		}[];
		assert.ok(cors, 'the CORS resource exists');
		const id = (c: Construct) => stack.getLogicalId(c.node.defaultChild as cdk.CfnElement);
		assert.deepStrictEqual(
			JSON.stringify(stack.resolve(cors.Properties.Buckets)).match(/uploadsbucket\w+|docsbucket\w+|unrelated\w+/g)?.sort(),
			[id(uploads.bucket as s3.Bucket), id(stack.node.findChild('docs').node.findChild('bucket'))].sort(),
			'the two buckets FileBuckets create, not the wrapped or unrelated one',
		);
		assert.deepStrictEqual(cors.Properties.Url, stack.resolve(site.url));
		assert.strictEqual(cors.Properties.EnvironmentName, 'production');
		assert.ok(cors.DependsOn.includes(id(site.siteDeploy.resource)), 'after the site deploy');
		// The site URL is never on a bucket: that would be a dependency cycle.
		for (const b of Object.values(t.findResources('AWS::S3::Bucket'))) {
			assert.doesNotMatch(JSON.stringify(b), /HostingSite/);
		}
		const policies = JSON.stringify(t.findResources('AWS::IAM::Policy'));
		assert.match(policies, /s3:PutBucketCORS/);
	});

	test('a FileBucket declared after AmplifyHosting gets the rule too', () => {
		const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '111122223333', region: 'us-east-2' } });
		new AmplifyHosting(stack, 'Hosting', { root });
		const late = new LateFileBucket(stack, 'late');
		const [cors] = Object.values(Template.fromStack(stack).findResources('Custom::AmplifyBucketCors')) as { Properties: Record<string, unknown> }[];
		assert.ok(cors, 'the CORS resource exists');
		assert.match(JSON.stringify(stack.resolve(cors.Properties.Buckets)), new RegExp(stack.getLogicalId(late.bucket.node.defaultChild as cdk.CfnElement)));
	});

	test("an app CORS rule with the site rule's ID is refused at synth", () => {
		const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '111122223333', region: 'us-east-2' } });
		new LateFileBucket(stack, 'docs', [{ id: 'cdk-blocks-amplify-site', allowedOrigins: ['https://x.example'], allowedMethods: [s3.HttpMethods.GET] }]);
		new AmplifyHosting(stack, 'Hosting', { root });
		assert.throws(() => Template.fromStack(stack), /has the ID cdk-blocks-amplify-site/);
	});

	test('a bucket with 99 app CORS rules is accepted, and one with 100 is refused at synth', () => {
		const withRules = (n: number) => {
			const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '111122223333', region: 'us-east-2' } });
			const rules = Array.from({ length: n }, (_, i) => ({ id: `r${i}`, allowedOrigins: [`https://r${i}.example`], allowedMethods: [s3.HttpMethods.GET] }));
			new LateFileBucket(stack, 'docs', rules);
			new AmplifyHosting(stack, 'Hosting', { root });
			return () => Template.fromStack(stack);
		};
		assert.doesNotThrow(withRules(99));
		assert.throws(withRules(100), /it has 100 CORS rules, and S3 allows 100/);
	});

	test('no FileBuckets, no CORS resource', () => {
		const { t } = synth();
		t.resourceCountIs('Custom::AmplifyBucketCors', 0);
	});

	test('a new app never sets ExistingApp', () => {
		const { t } = synth();
		const deploy = Object.values(t.findResources('Custom::AmplifySiteDeploy'))[0] as {
			Properties: Record<string, unknown>;
		};
		assert.strictEqual(deploy.Properties.ExistingApp, undefined);
	});

	test('Git pushes and pull requests deploy nothing unless allowed, on every environment the stack declares', () => {
		const off = { DeploymentTriggerEvents: [] };
		synth().t.hasResourceProperties('AWS::AmplifyGen3::App', {
			ProductionEnvironment: Match.objectLike({
				SourceConfig: { GitSource: { BranchMatchPatterns: ['main'], ...off } },
			}),
			PreviewEnvironment: Match.objectLike({
				SourceConfig: { GitSource: { BranchMatchPatterns: ['*', '!main'], ...off } },
			}),
		});
		synth({ environment: 'staging' }).t.hasResourceProperties('AWS::AmplifyGen3::Environment', {
			SourceConfig: { GitSource: { BranchMatchPatterns: ['staging'], ...off } },
		});
		const allowed = synth({ allowGitDeploys: true }).t;
		const app = Object.values(allowed.findResources('AWS::AmplifyGen3::App'))[0] as {
			Properties: Record<string, { SourceConfig?: unknown }>;
		};
		assert.strictEqual(app.Properties.ProductionEnvironment.SourceConfig, undefined);
		assert.strictEqual(app.Properties.PreviewEnvironment.SourceConfig, undefined);
	});

	test('a preview role name over 64 characters is refused, not cut (which could drop the Region)', () => {
		assert.throws(() => synth({ appName: 'a'.repeat(50), environment: 'preview' }), /over IAM's 64 characters/);
	});

	test("allowGitDeploys with onExternalDeployment 'fail' warns at synth", () => {
		const app = new cdk.App();
		const stack = new cdk.Stack(app, 'W', { env: { account: '111122223333', region: 'us-east-2' } });
		new AmplifyHosting(stack, 'Hosting', { root, allowGitDeploys: true });
		const warnings = Annotations.fromStack(stack).findWarning(
			'*',
			Match.stringLikeRegexp('every Git deploy makes the next stack deploy stop'),
		);
		assert.strictEqual(warnings.length, 1);
		const quiet = new cdk.Stack(app, 'Q', { env: { account: '111122223333', region: 'us-east-2' } });
		new AmplifyHosting(quiet, 'Hosting', { root, allowGitDeploys: true, onExternalDeployment: 'deploy' });
		assert.strictEqual(
			Annotations.fromStack(quiet).findWarning('*', Match.stringLikeRegexp('every Git deploy')).length,
			0,
		);
	});

	test('refuses a root with no amplify.jsonc and no appName', () => {
		const empty = fs.mkdtempSync(join(os.tmpdir(), 'amplify-hosting-empty-'));
		try {
			assert.throws(() => synth({ root: empty }), /no appName was given/);
		} finally {
			fs.rmSync(empty, { recursive: true, force: true });
		}
	});
});
