// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { getRegisteredConfigValue } from '../cdk/config-registry.js';
import { AmplifyHosting, corsRuleId, rewritesApi, siteUrlVariable, unknownOrigin } from './amplify-hosting.js';
import { SITE_METADATA_TYPE, siteContextKey } from './site-spec.js';

let root: string;
before(() => {
	root = fs.mkdtempSync(join(os.tmpdir(), 'amplify-hosting-'));
	fs.writeFileSync(join(root, 'amplify.jsonc'), '{\n  // the app\n  "name": "my-site",\n  "env": { "production": {}, "preview": {}, },\n}\n');
	fs.writeFileSync(join(root, 'package.json'), '{"name":"site"}');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const URL_ = 'https://my-site.amplify.app';

function synth(
	props: Partial<ConstructorParameters<typeof AmplifyHosting>[2]> = {},
	o: { context?: Record<string, unknown>; region?: string; edit?: (stack: cdk.Stack, site: AmplifyHosting) => void } = {},
) {
	const app = new cdk.App({ context: o.context });
	const stack = o.region ? new cdk.Stack(app, 'S', { env: { account: '111122223333', region: o.region } }) : backendStack(app);
	(stack as unknown as Record<symbol, unknown>)[Symbol.for('blocks:BackendRoot')] = true;
	const site = new AmplifyHosting(stack, 'Hosting', { root, ...props });
	o.edit?.(stack, site);
	return { site, stack, t: Template.fromStack(stack) };
}

/** A stack marked as a Blocks backend's, as BlocksStack is (AmplifyHosting must be in one). */
function backendStack(app: cdk.App, id = 'S'): cdk.Stack {
	const stack = new cdk.Stack(app, id, { env: { account: '111122223333', region: 'us-east-2' } });
	(stack as unknown as Record<symbol, unknown>)[Symbol.for('blocks:BackendRoot')] = true;
	return stack;
}

/** The context the deploy step writes once the environment has a URL. */
const known = (env = 'production', value: Record<string, unknown> = { url: URL_ }, app = 'my-site') => ({
	[siteContextKey('111122223333', 'us-east-2', app, env)]: value,
});

/** FileBucket's shape: a construct whose `bucket` is its child `bucket`. */
class FakeFileBucket extends Construct {
	readonly bucket: s3.Bucket;
	constructor(scope: Construct, id: string, cors?: s3.CorsRule[]) {
		super(scope, id);
		this.bucket = new s3.Bucket(this, 'bucket', { cors });
	}
}

const fakeApi = (stack: cdk.Stack) => {
	const holder = new Construct(stack, 'Api');
	return Object.assign(holder, { apiUrl: 'https://api.example.com/', publishPublicOrigin: () => {} }) as never;
};

const siteOutput = (t: Template) => {
	const outputs = t.findOutputs('*');
	const key = Object.keys(outputs).find((k) => /AmplifySite[0-9A-F]{8}$/.test(k));
	assert.ok(key, 'AmplifySite output');
	return outputs[key].Value as unknown;
};

describe('AmplifyHosting', () => {
	test('declares the app with both environments and their roles, kept by default when the stack lets go of them', () => {
		const { t } = synth();
		t.hasResource('AWS::AmplifyGen3::App', {
			// A destroy, a removal of AmplifyHosting and a new appName (a replacement) all keep the app.
			DeletionPolicy: 'Retain',
			UpdateReplacePolicy: 'Retain',
			Properties: {
				AppName: 'my-site',
				ProductionEnvironment: Match.objectLike({ EnvironmentRolePermissionMode: 'FULL', EnvironmentRoleArn: Match.anyValue() }),
				PreviewEnvironment: Match.objectLike({ EnvironmentRoleArn: Match.anyValue() }),
			},
		});
		const roles = t.findResources('AWS::IAM::Role');
		assert.strictEqual(Object.keys(roles).length, 2);
		// Their logical IDs name the app, so a rename removes them: kept too, with their inline logs policy (682).
		for (const r of Object.values(roles)) assert.strictEqual(r.DeletionPolicy, 'Retain');
		for (const r of Object.values(roles)) assert.strictEqual(r.UpdateReplacePolicy, 'Retain');
		// Unnamed: a kept role can't collide with the next deploy's.
		for (const r of Object.values(roles)) assert.strictEqual(r.Properties.RoleName, undefined);
		assert.ok(JSON.stringify(t.findOutputs('*')).includes('\\"kept\\":true'));
		// The opt-out: deleted with the stack, and replaced with a new appName, roles included.
		const gone = synth({ removalPolicy: cdk.RemovalPolicy.DESTROY }).t;
		gone.hasResource('AWS::AmplifyGen3::App', { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete' });
		for (const r of Object.values(gone.findResources('AWS::IAM::Role'))) assert.strictEqual(r.DeletionPolicy, 'Delete');
		assert.ok(JSON.stringify(gone.findOutputs('*')).includes('\\"kept\\":false'));
		// No custom resource and no Lambda: the deploy step deploys the site.
		assert.deepStrictEqual(t.findResources('AWS::Lambda::Function'), {});
		assert.deepStrictEqual(t.findResources('AWS::CloudFormation::CustomResource'), {});
	});

	test("each environment role reaches only its own environment's log groups, and can't change the build group's retention", () => {
		const { t } = synth();
		const statements = Object.values(t.findResources('AWS::IAM::Role')).flatMap(
			(r) => r.Properties.Policies[0].PolicyDocument.Statement as { Action: string[]; Resource: unknown }[],
		);
		const own = statements.filter((s) => !JSON.stringify(s.Resource).includes('/build'));
		const build = statements.filter((s) => JSON.stringify(s.Resource).includes('/build'));
		assert.ok(own.some((s) => JSON.stringify(s.Resource).includes('/aws/amplifygen3/my-site/production/*')));
		assert.ok(own.some((s) => JSON.stringify(s.Resource).includes('/aws/amplifygen3/my-site/preview/*')));
		assert.ok(statements.every((s) => !JSON.stringify(s.Resource).includes('/aws/amplifygen3/my-site/*')), 'no app-wide pattern');
		assert.strictEqual(build.length, 2);
		for (const s of build) assert.ok(!s.Action.includes('logs:PutRetentionPolicy'), JSON.stringify(s));
		// The logs statements are part of the role's own resource.
		assert.deepStrictEqual(t.findResources('AWS::IAM::Policy'), {});
	});

	test('a new appName gets new roles, so a kept app keeps one that still trusts it', () => {
		const ids = (appName?: string) => Object.keys(synth({ appName }).t.findResources('AWS::IAM::Role')).sort();
		assert.notDeepStrictEqual(ids(), ids('renamed'));
	});

	test('production declares its variables in the template, preview declares none', () => {
		const { t } = synth({ variables: { FOO: 'bar' } });
		const app = Object.values(t.findResources('AWS::AmplifyGen3::App'))[0].Properties;
		const vars = app.ProductionEnvironment.EnvironmentVariables.map((v: { Key: string }) => v.Key).sort();
		assert.deepStrictEqual(vars, ['BLOCKS_PLATFORM_ENV', 'FOO']);
		assert.strictEqual(app.PreviewEnvironment.EnvironmentVariables, undefined);
	});

	test("records the site's settings for the deploy step, and the metadata the lookup reads", () => {
		const { t, stack } = synth({ exclude: ['docs'], onExternalDeployment: 'deploy' });
		const value = JSON.stringify(stack.resolve(siteOutput(t)));
		for (const s of ['\\"app\\":\\"my-site\\"', '\\"environment\\":\\"production\\"', '\\"exclude\\":[\\"docs\\"]', '\\"onExternalDeployment\\":\\"deploy\\"', '\\"manageVariables\\":false', '\\"url\\":\\"\\"']) {
			assert.ok(value.includes(s), `${s} in ${value}`);
		}
		const meta = stack.node.findChild('Hosting').node.metadata.find((m) => m.type === SITE_METADATA_TYPE);
		assert.deepStrictEqual(meta?.data, {
			account: '111122223333',
			accountPinned: true,
			region: 'us-east-2',
			app: 'my-site',
			environment: 'production',
			contextKey: siteContextKey('111122223333', 'us-east-2', 'my-site', 'production'),
			mustExist: false,
			existingApp: false,
			kept: true,
		});
	});

	test("without a known URL, the API's origin isn't set and FileBuckets get no rule", () => {
		const { t } = synth({}, { edit: (stack) => new FakeFileBucket(stack, 'Files') });
		const bucket = Object.values(t.findResources('AWS::S3::Bucket'))[0];
		assert.strictEqual(bucket.Properties?.CorsConfiguration, undefined);
		assert.deepStrictEqual(Object.keys(t.findOutputs('*')).filter((k) => k.includes('HostingUrl')), []);
	});

	test('with the URL in context, FileBuckets get a rule keyed by app and environment, beside their own', () => {
		const { t, site } = synth(
			{},
			{
				context: known(),
				edit: (stack) => {
					new FakeFileBucket(stack, 'Files', [{ id: 'mine', allowedOrigins: ['https://x.example'], allowedMethods: [s3.HttpMethods.GET] }]);
				},
			},
		);
		assert.strictEqual(site.url, URL_);
		t.hasResourceProperties('AWS::S3::Bucket', {
			CorsConfiguration: {
				CorsRules: [
					Match.objectLike({ Id: 'mine' }),
					{ Id: corsRuleId('my-site', 'production'), AllowedOrigins: [URL_], AllowedMethods: ['GET', 'PUT', 'HEAD'], AllowedHeaders: ['*'], ExposedHeaders: ['ETag'], MaxAge: 3000 },
				],
			},
		});
		t.hasOutput('*', { Value: URL_ });
	});

	test('two sites in one stack each keep their own CORS rule', () => {
		const app = new cdk.App({ context: { ...known(), ...known('production', { url: 'https://other.amplify.app' }, 'other') } });
		const stack = backendStack(app);
		new FakeFileBucket(stack, 'Files');
		new AmplifyHosting(stack, 'A', { root });
		new AmplifyHosting(stack, 'B', { root, appName: 'other' });
		const rules = Object.values(Template.fromStack(stack).findResources('AWS::S3::Bucket'))[0].Properties.CorsConfiguration.CorsRules;
		assert.deepStrictEqual(
			rules.map((r: { Id: string }) => r.Id).sort(),
			[corsRuleId('my-site', 'production'), corsRuleId('other', 'production')].sort(),
		);
	});

	test('a FileBucket declared after AmplifyHosting gets the rule too', () => {
		const { t } = synth({}, { context: known(), edit: (stack) => new FakeFileBucket(stack, 'Late') });
		t.hasResourceProperties('AWS::S3::Bucket', { CorsConfiguration: { CorsRules: [Match.objectLike({ AllowedOrigins: [URL_] })] } });
	});

	test("an app rule with the site rule's ID, or a bucket already at S3's 100 rules, is refused", () => {
		const id = corsRuleId('my-site', 'production');
		assert.throws(
			() => synth({}, { context: known(), edit: (stack) => new FakeFileBucket(stack, 'F', [{ id, allowedOrigins: ['*'], allowedMethods: [s3.HttpMethods.GET] }]) }),
			/has a CORS rule with the ID/,
		);
		const rules = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, allowedOrigins: ['*'], allowedMethods: [s3.HttpMethods.GET] }));
		synth({}, { context: known(), edit: (stack) => new FakeFileBucket(stack, 'F', rules(99)) });
		assert.throws(() => synth({}, { context: known(), edit: (stack) => new FakeFileBucket(stack, 'F', rules(100)) }), /already has 100 CORS rules/);
	});

	test("the site's URL is the API's public origin only when the site rewrites /cdk-blocks/* to it", () => {
		fs.writeFileSync(join(root, 'next.config.mjs'), "import { withBlocks } from './cdk-blocks/next';\nexport default withBlocks({});\n");
		try {
			assert.strictEqual(rewritesApi(root), true);
			fs.writeFileSync(join(root, 'next.config.mjs'), 'export default withBlocks(nextConfig, {\n  sameOrigin: false,\n});\n');
			assert.strictEqual(rewritesApi(root), false);
			fs.writeFileSync(join(root, 'next.config.mjs'), '// withBlocks( in a comment\nexport default {};\n');
			assert.strictEqual(rewritesApi(root), false);
			fs.writeFileSync(join(root, 'next.config.mjs'), "export default { rewrites: () => [{ source: '/cdk-blocks/:p*', destination: 'x' }] };\n");
			assert.strictEqual(rewritesApi(root), true);
		} finally {
			fs.rmSync(join(root, 'next.config.mjs'));
		}
	});

	test("a preview stack declares nothing on the app, grants go to preview's role read from Amplify, and the step sets its variables", () => {
		const { t, stack } = synth({ environment: 'preview' });
		assert.deepStrictEqual(t.findResources('AWS::AmplifyGen3::App'), {});
		assert.ok(JSON.stringify(stack.resolve(siteOutput(t))).includes('\\"manageVariables\\":true'));
		const meta = stack.node.findChild('Hosting').node.metadata.find((m) => m.type === SITE_METADATA_TYPE)?.data as { mustExist: boolean };
		assert.strictEqual(meta.mustExist, true);
		const roleArn = 'arn:aws:iam::111122223333:role/S-HostingpreviewRole-abc';
		const withRole = synth(
			{ environment: 'preview' },
			{
				context: known('preview', { url: URL_, roleArn }),
				edit: (_stack, site) => site.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] })),
			},
		);
		assert.strictEqual(withRole.site.role.roleArn, roleArn);
		const policies = Object.values(withRole.t.findResources('AWS::IAM::Policy'));
		assert.deepStrictEqual(policies.map((p) => p.Properties.Roles), [['S-HostingpreviewRole-abc']]);
	});

	test('a custom environment is its own Environment resource with its own role and logs; declares its variables like production', () => {
		const { t, stack } = synth({ environment: 'staging', variables: { FOO: 'bar' } });
		t.hasResource('AWS::AmplifyGen3::Environment', {
			DeletionPolicy: 'Retain',
			UpdateReplacePolicy: 'Retain',
			Properties: Match.objectLike({ AppName: 'my-site', EnvironmentName: 'staging' }),
		});
		for (const r of Object.values(t.findResources('AWS::IAM::Role'))) assert.strictEqual(r.DeletionPolicy, 'Retain');
		const env = Object.values(t.findResources('AWS::AmplifyGen3::Environment'))[0];
		assert.deepStrictEqual(env.Properties.EnvironmentVariables.map((v: { Key: string }) => v.Key).sort(), ['BLOCKS_PLATFORM_ENV', 'FOO']);
		assert.ok(JSON.stringify(t.findResources('AWS::IAM::Role')).includes('/aws/amplifygen3/my-site/staging/*'));
		assert.ok(JSON.stringify(stack.resolve(siteOutput(t))).includes('\\"manageVariables\\":false'));
	});

	test("nothing waits for a custom environment: the plan check is the deploy step's, before cdk deploy (746)", () => {
		const stack = backendStack(new cdk.App());
		const api = new Construct(stack, 'Api');
		new s3.Bucket(api, 'ApiStore');
		(stack as unknown as Record<symbol, unknown>)[Symbol.for('blocks:FrameworkChildren')] = new Set([api]);
		new AmplifyHosting(stack, 'Site', { root, environment: 'staging' });
		new FakeFileBucket(stack, 'Files');
		const resources = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; DependsOn?: string[] }>;
		const [env] = Object.keys(resources).filter((id) => resources[id].Type === 'AWS::AmplifyGen3::Environment');
		for (const [id, r] of Object.entries(resources)) assert.ok(!(r.DependsOn ?? []).includes(env), `${id} doesn't wait for the environment`);
	});

	test("an existing app: nothing declared on the app, and the role is the environment's, read into context", () => {
		const { t, site, stack } = synth({ existingApp: true });
		assert.deepStrictEqual(t.findResources('AWS::AmplifyGen3::App'), {});
		assert.deepStrictEqual(t.findResources('AWS::IAM::Role'), {});
		assert.ok(JSON.stringify(stack.resolve(siteOutput(t))).includes('\\"existingApp\\":true'));
		const meta = stack.node.findChild('Hosting').node.metadata.find((m) => m.type === SITE_METADATA_TYPE)?.data as { mustExist: boolean };
		assert.strictEqual(meta.mustExist, true);
		assert.ok(site.role.roleArn.includes('not-yet-known'));
		const withRole = synth({ existingApp: true }, { context: known('production', { url: URL_, roleArn: 'arn:aws:iam::111122223333:role/cli-role' }) });
		assert.strictEqual(withRole.site.role.roleArn, 'arn:aws:iam::111122223333:role/cli-role');
		// Grants to an imported, immutable role change nothing.
		withRole.site.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] }));
		assert.deepStrictEqual(Template.fromStack(withRole.stack).findResources('AWS::IAM::Policy'), {});
	});

	test('Git pushes and pull requests deploy nothing unless allowed', () => {
		const app = Object.values(synth().t.findResources('AWS::AmplifyGen3::App'))[0].Properties;
		assert.deepStrictEqual(app.ProductionEnvironment.SourceConfig, { GitSource: { BranchMatchPatterns: ['main'], DeploymentTriggerEvents: [] } });
		assert.deepStrictEqual(app.PreviewEnvironment.SourceConfig, { GitSource: { BranchMatchPatterns: ['*', '!main'], DeploymentTriggerEvents: [] } });
		const allowed = Object.values(synth({ allowGitDeploys: true, onExternalDeployment: 'deploy' }).t.findResources('AWS::AmplifyGen3::App'))[0].Properties;
		assert.strictEqual(allowed.ProductionEnvironment.SourceConfig, undefined);
	});

	test("allowGitDeploys with onExternalDeployment 'fail' warns at synth", () => {
		const { stack } = synth({ allowGitDeploys: true });
		Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('allowGitDeploys is true'));
	});

	test('a Region without the Amplify types is refused at synth, unless the check is turned off', () => {
		assert.throws(() => synth({}, { region: 'eu-central-1' }), /aren't available in eu-central-1/);
		synth({}, { region: 'eu-central-1', context: { '@aws-cdk-blocks/core:amplifySkipRegionCheck': true } });
	});

	test('a site inside an npm workspace is refused', () => {
		const ws = fs.mkdtempSync(join(os.tmpdir(), 'amplify-ws-'));
		try {
			fs.writeFileSync(join(ws, 'package.json'), JSON.stringify({ workspaces: ['apps/*'] }));
			fs.mkdirSync(join(ws, 'apps', 'web'), { recursive: true });
			fs.writeFileSync(join(ws, 'apps', 'web', 'amplify.jsonc'), '{"name":"w"}');
			assert.throws(() => synth({ root: join(ws, 'apps', 'web') }), /inside the npm workspace/);
		} finally {
			fs.rmSync(ws, { recursive: true, force: true });
		}
	});

	test('refuses a root with no amplify.jsonc and no appName', () => {
		const empty = fs.mkdtempSync(join(os.tmpdir(), 'amplify-empty-'));
		try {
			assert.throws(() => synth({ root: empty }), /no appName was given/);
		} finally {
			fs.rmSync(empty, { recursive: true, force: true });
		}
	});

	test("before the URL is known, the API's allowlist matches nothing (fails closed); once known, the site's URL", () => {
		const reg = (context?: Record<string, unknown>) => {
			const app = new cdk.App({ context });
			const stack = backendStack(app);
			const api = fakeApi(stack);
			new AmplifyHosting(stack, 'Hosting', { root, api, sameOriginApi: true });
			return getRegisteredConfigValue(api as never, 'CORS_HOSTING_ORIGINS');
		};
		assert.strictEqual(reg(), unknownOrigin('my-site', 'production'));
		assert.strictEqual(reg(known()), URL_);
	});

	test('with an API, BLOCKS_API_URL comes from it', () => {
		const app = new cdk.App();
		const stack = backendStack(app);
		new AmplifyHosting(stack, 'Hosting', { root, api: fakeApi(stack) });
		const vars = Object.values(Template.fromStack(stack).findResources('AWS::AmplifyGen3::App'))[0].Properties.ProductionEnvironment.EnvironmentVariables;
		assert.ok(vars.some((v: { Key: string; Value: string }) => v.Key === 'BLOCKS_API_URL' && v.Value === 'https://api.example.com/'));
	});
	test('the CORS rule ID names the environment, and app/environment pairs that join alike still differ', () => {
		assert.notStrictEqual(corsRuleId('my-site', 'production'), corsRuleId('my-site', 'staging'));
		assert.notStrictEqual(corsRuleId('shop-web', 'blue'), corsRuleId('shop', 'web-blue'));
		assert.ok(corsRuleId('a'.repeat(300), 'production').length <= 255);
		// A long app name cuts the readable part: the hash still tells the environments apart.
		assert.notStrictEqual(corsRuleId('a'.repeat(200), 'staging'), corsRuleId('a'.repeat(200), 'qa'));
		// Two environments' stacks with FileBuckets in one account: each rule ID is its own.
		const ids = (env: string) =>
			Object.values(synth({ environment: env }, { context: known(env), edit: (stack) => new FakeFileBucket(stack, 'Files') }).t.findResources('AWS::S3::Bucket'))[0]
				.Properties.CorsConfiguration.CorsRules.map((r: { Id: string }) => r.Id);
		assert.notDeepStrictEqual(ids('staging'), ids('qa'));
	});

	test('custom domains routed to the environment and extra origins are trusted; a custom domain is the public origin', () => {
		fs.writeFileSync(join(root, 'next.config.mjs'), "import { withBlocks } from './cdk-blocks/next';\nexport default withBlocks({});\n");
		try {
			const app = new cdk.App({ context: known('production', { url: URL_, domains: ['https://www.example.com'] }) });
			const stack = backendStack(app);
			const api = fakeApi(stack);
			new FakeFileBucket(stack, 'Files');
			const site = new AmplifyHosting(stack, 'Hosting', { root, api, origins: ['https://cdn.example.net'] });
			assert.deepStrictEqual(site.origins, [URL_, 'https://www.example.com', 'https://cdn.example.net']);
			assert.strictEqual(getRegisteredConfigValue(api, 'CORS_HOSTING_ORIGINS'), site.origins.join(','));
			assert.strictEqual(getRegisteredConfigValue(api, 'BLOCKS_PUBLIC_ORIGIN'), 'https://www.example.com');
			const rule = Object.values(Template.fromStack(stack).findResources('AWS::S3::Bucket'))[0].Properties.CorsConfiguration.CorsRules[0];
			assert.deepStrictEqual(rule.AllowedOrigins, site.origins);
		} finally {
			fs.rmSync(join(root, 'next.config.mjs'));
		}
		assert.throws(() => synth({ origins: ['www.example.com'] }), /origins must be https:\/\/ and a host/);
		assert.throws(() => synth({ origins: ['https://x.example/path'] }), /origins must be/);
	});

	test('two sites on one API each keep their origin', () => {
		const app = new cdk.App({ context: { ...known(), ...known('production', { url: 'https://other.amplify.app' }, 'other') } });
		const stack = backendStack(app);
		const api = fakeApi(stack);
		new AmplifyHosting(stack, 'A', { root, api, sameOriginApi: false });
		new AmplifyHosting(stack, 'B', { root, api, appName: 'other', sameOriginApi: false });
		assert.strictEqual(getRegisteredConfigValue(api, 'CORS_HOSTING_ORIGINS'), `${URL_},https://other.amplify.app`);
	});

	test("two sites on one API: the computes' variable names both sites' origins, so either site's change starts fresh computes", () => {
		const env = (ctx: Record<string, unknown>) => {
			const app = new cdk.App({ context: ctx });
			const stack = backendStack(app);
			const vars: Record<string, string> = {};
			(stack as unknown as Record<symbol, unknown>)[Symbol.for('BLOCKS_COMPUTE_REGISTRY')] = [{ setEnv: (k: string, v: string) => (vars[k] = v) }];
			const api = Object.assign(stack, { apiUrl: 'https://api.example.com/' }) as never;
			new AmplifyHosting(stack, 'A', { root, api, sameOriginApi: false });
			new AmplifyHosting(stack, 'B', { root, api, appName: 'other', sameOriginApi: false });
			return vars.BLOCKS_AMPLIFY_SITE_URL;
		};
		const both = { ...known(), ...known('production', { url: 'https://other.amplify.app' }, 'other') };
		assert.strictEqual(env(both), `${URL_},https://other.amplify.app`);
		// Only the first-declared site gains a custom domain: the variable still changes.
		const domain = { ...both, ...known('production', { url: URL_, domains: ['https://www.example.com'] }) };
		assert.strictEqual(env(domain), `${URL_},https://other.amplify.app,https://www.example.com`);
	});

	test("a change of the public origin alone changes the computes' variable, so warm computes build sign-in redirects for the new host (698)", () => {
		const env = (ctx: Record<string, unknown>) => {
			const stack = backendStack(new cdk.App({ context: ctx }));
			const vars: Record<string, string> = {};
			(stack as unknown as Record<symbol, unknown>)[Symbol.for('BLOCKS_COMPUTE_REGISTRY')] = [{ setEnv: (k: string, v: string) => (vars[k] = v) }];
			const api = Object.assign(stack, { apiUrl: 'https://api.example.com/', publishPublicOrigin: () => {} }) as never;
			new AmplifyHosting(stack, 'A', { root, api, sameOriginApi: true, origins: ['https://www.example.com'] });
			return vars.BLOCKS_AMPLIFY_SITE_URL;
		};
		// Set in origins before the custom domain is active, then active: the same set of origins.
		const before = env(known());
		const after = env(known('production', { url: URL_, domains: ['https://www.example.com'] }));
		assert.notStrictEqual(before, after);
		assert.strictEqual(after, `${URL_},https://www.example.com;public=https://www.example.com`);
		assert.strictEqual(siteUrlVariable([]), '');
		assert.strictEqual(siteUrlVariable([{ origins: ['https://a.example.com'] }]), 'https://a.example.com');
	});

	test("a preview stack without preview's role in context leaves grants out, with a warning, instead of granting to a role that doesn't exist", () => {
		const { t, stack } = synth({ environment: 'preview' }, { edit: (s, site) => void new s3.Bucket(s, 'Data').grantRead(site) });
		assert.deepStrictEqual(t.findResources('AWS::IAM::Policy'), {});
		assert.ok(!JSON.stringify(t.toJSON()).includes('not-yet-known'), 'no policy names the placeholder role');
		Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp("preview's role isn't in cdk.context.json yet"));
		// The grant made no policy at all: nothing for the policy check to take the role out of.
		Annotations.fromStack(stack).hasNoWarning('*', Match.stringLikeRegexp('names site.role'));
	});

	test("the policy of grants to a role isn't kept, even though the role is: a grant removed from the code is revoked", () => {
		const grant = { edit: (s: cdk.Stack, site: AmplifyHosting) => void new s3.Bucket(s, 'Data').grantRead(site) };
		const policies = (t: Template) => Object.values(t.findResources('AWS::IAM::Policy'));
		for (const o of [{}, { environment: 'staging' }, { removalPolicy: cdk.RemovalPolicy.DESTROY }]) {
			const found = policies(synth(o, grant).t);
			assert.ok(found.length);
			for (const p of found) {
				assert.strictEqual(p.DeletionPolicy, undefined);
				assert.strictEqual(p.UpdateReplacePolicy, undefined);
			}
		}
		// The role is kept, with its inline logs policy.
		for (const r of Object.values(synth({}, grant).t.findResources('AWS::IAM::Role'))) assert.strictEqual(r.DeletionPolicy, 'Retain');
	});

	test("the managed policies CDK splits a large grant policy into aren't kept either (816)", () => {
		// Enough grants that CDK splits the role's inline policy (about 10 KB) into OverflowPolicy<n>.
		const many = {
			edit: (s: cdk.Stack, site: AmplifyHosting) => {
				for (let i = 0; i < 120; i++) {
					site.role.addToPrincipalPolicy(
						new iam.PolicyStatement({ actions: [`s3:GetObject`, `s3:PutObject`], resources: [`arn:aws:s3:::a-fairly-long-bucket-name-for-the-split-${i}/some/prefix/*`] }),
					);
				}
			},
		};
		const { t } = synth({}, many);
		const overflow = Object.entries(t.findResources('AWS::IAM::ManagedPolicy')).filter(([id]) => /OverflowPolicy/.test(id));
		assert.ok(overflow.length, 'CDK split the policy');
		for (const [id, p] of overflow) assert.strictEqual(p.DeletionPolicy, undefined, id);
	});

	test("an explicit iam.Policy or ManagedPolicy naming preview's not-yet-known role leaves it out, with a warning (732)", () => {
		const { t, stack } = synth(
			{ environment: 'preview' },
			{
				edit: (s, site) => {
					new iam.Policy(s, 'Read', { roles: [site.role], statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] })] });
					const other = new iam.Role(s, 'Other', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
					new iam.Policy(s, 'Both', { roles: [site.role, other], statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] })] });
					new iam.ManagedPolicy(s, 'Managed', { roles: [site.role], statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] })] });
				},
			},
		);
		assert.ok(!JSON.stringify(t.toJSON()).includes('not-yet-known'), 'no policy names the placeholder role');
		// The policy attached to nothing else is left out; the others keep their other attachments.
		const policies = t.findResources('AWS::IAM::Policy');
		assert.deepStrictEqual(Object.keys(policies).map((id) => id.replace(/[0-9A-F]{8}$/, '')), ['Both']);
		assert.strictEqual(Object.values(t.findResources('AWS::IAM::ManagedPolicy'))[0].Properties.Roles, undefined);
		Annotations.fromStack(stack).hasWarning('/S/Read', Match.stringLikeRegexp("names site.role, which isn't in cdk.context.json yet"));
		// Once the role is known, the policy attaches to it.
		const roleArn = 'arn:aws:iam::111122223333:role/S-HostingpreviewRole-abc';
		const knownRole = synth(
			{ environment: 'preview' },
			{
				context: known('preview', { url: URL_, roleArn }),
				edit: (s, site) => void new iam.Policy(s, 'Read', { roles: [site.role], statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] })] }),
			},
		);
		assert.deepStrictEqual(Object.values(knownRole.t.findResources('AWS::IAM::Policy')).map((p) => p.Properties.Roles), [['S-HostingpreviewRole-abc']]);
	});

	test("with an embedded BlocksBackend, the environment roles get its permissions boundary like Hosting's (772)", () => {
		const stack = backendStack(new cdk.App());
		const covered: string[] = [];
		// The coverage the backend's defaults.permissionsBoundary visitor walks (see cdk/blocks-roles.ts).
		const backend = new Construct(stack, 'Backend');
		(backend as unknown as Record<symbol, unknown>)[Symbol.for('blocks:BackendRoot')] = true;
		Object.assign(backend, { apiUrl: 'https://api.example.com/', publishPublicOrigin: () => {}, defaults: { appIdentity: { id: 'shop' } } });
		return import('../cdk/blocks-roles.js').then(({ forEachBlocksRole }) => {
			forEachBlocksRole(backend, (role) => covered.push(role.node.path));
			new AmplifyHosting(stack, 'Site', { root, api: backend as never });
			Template.fromStack(stack);
			assert.ok(covered.some((p) => p.startsWith('S/Site/productionRole')), covered.join(', '));
			assert.ok(covered.some((p) => p.startsWith('S/Site/previewRole')), covered.join(', '));
			// And the app tag, like Hosting's resources.
			for (const r of Object.values(Template.fromStack(stack).findResources('AWS::IAM::Role'))) {
				assert.ok((r.Properties.Tags as { Key: string; Value: string }[]).some((t) => t.Value === 'shop'), JSON.stringify(r.Properties.Tags));
			}
		});
	});

	test("a stack without env.account records no account in the site's settings; one that pins it does", () => {
		const prev = process.env.CDK_DEFAULT_ACCOUNT;
		process.env.CDK_DEFAULT_ACCOUNT = '111122223333';
		try {
			const stack = new cdk.Stack(new cdk.App(), 'S', { env: { region: 'us-east-2' } });
			(stack as unknown as Record<symbol, unknown>)[Symbol.for('blocks:BackendRoot')] = true;
			new AmplifyHosting(stack, 'Hosting', { root });
			const spec = JSON.parse(stack.resolve(siteOutput(Template.fromStack(stack))) as string) as { account?: string };
			assert.strictEqual(spec.account, undefined);
			const meta = stack.node.findChild('Hosting').node.metadata.find((m) => m.type === SITE_METADATA_TYPE)?.data as { accountPinned?: boolean };
			assert.strictEqual(meta.accountPinned, undefined);
		} finally {
			if (prev === undefined) delete process.env.CDK_DEFAULT_ACCOUNT;
			else process.env.CDK_DEFAULT_ACCOUNT = prev;
		}
		const { t, stack } = synth();
		assert.strictEqual((JSON.parse(stack.resolve(siteOutput(t)) as string) as { account?: string }).account, '111122223333');
		const meta = stack.node.findChild('Hosting').node.metadata.find((m) => m.type === SITE_METADATA_TYPE)?.data as { accountPinned?: boolean };
		assert.strictEqual(meta.accountPinned, true);
	});

	test('a site in a pnpm workspace without its own package-lock.json is refused', () => {
		const ws = fs.mkdtempSync(join(os.tmpdir(), 'amplify-pnpm-'));
		try {
			fs.writeFileSync(join(ws, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
			const web = join(ws, 'apps', 'web');
			fs.mkdirSync(web, { recursive: true });
			fs.writeFileSync(join(web, 'amplify.jsonc'), '{"name":"w"}');
			assert.throws(() => synth({ root: web }), /inside the pnpm workspace/);
			// Its own lockfile, or a settings-only file: not refused.
			fs.writeFileSync(join(web, 'package-lock.json'), '{}');
			synth({ root: web });
			fs.rmSync(join(web, 'package-lock.json'));
			fs.writeFileSync(join(ws, 'pnpm-workspace.yaml'), 'onlyBuiltDependencies:\n  - esbuild\n');
			synth({ root: web });
		} finally {
			fs.rmSync(ws, { recursive: true, force: true });
		}
	});

	test("a quoted 'sameOrigin': false is seen too", () => {
		try {
			for (const key of ["'sameOrigin'", '"sameOrigin"']) {
				fs.writeFileSync(join(root, 'next.config.mjs'), `export default withBlocks(nextConfig, { ${key}: false });\n`);
				assert.strictEqual(rewritesApi(root), false, key);
			}
		} finally {
			fs.rmSync(join(root, 'next.config.mjs'));
		}
	});

	test("AmplifyHosting must be in the Blocks backend's stack: npm run deploy deploys only those sites", () => {
		const app = new cdk.App();
		const backend = backendStack(app, 'Backend');
		const api = Object.assign(new Construct(backend, 'Api'), { apiUrl: 'https://api.example.com/' });
		(api as unknown as Record<symbol, unknown>)[Symbol.for('blocks:BackendRoot')] = true;
		const other = new cdk.Stack(app, 'Other', { env: { account: '111122223333', region: 'us-east-2' } });
		assert.throws(() => new AmplifyHosting(other, 'Hosting', { root, api: api as never }), /declare AmplifyHosting in that stack/);
		const lone = new cdk.Stack(new cdk.App(), 'Lone', { env: { account: '111122223333', region: 'us-east-2' } });
		new AmplifyHosting(lone, 'Hosting', { root });
		assert.throws(() => Template.fromStack(lone), /has no Blocks backend/);
	});

	test("the context key names the account, so another account's cached URL is never trusted", () => {
		const other = { [siteContextKey('999999999999', 'us-east-2', 'my-site', 'production')]: { url: 'https://staging.amplify.app' } };
		assert.strictEqual(synth({}, { context: other }).site.url, '');
		assert.strictEqual(synth({}, { context: known() }).site.url, URL_);
	});
	test("the cdk entry points don't load aws-amplifygen3 until an AmplifyHosting is constructed, which then needs aws-cdk-lib 2.279.0", () => {
		// A child process in which aws-cdk-lib has no aws-amplifygen3 (as before 2.279.0): resolving it, by
		// import or require, throws. The entry points must still load, and constructing must say what to install.
		const script = `
			import { registerHooks } from 'node:module';
			registerHooks({
				resolve(specifier, context, next) {
					if (specifier.includes('aws-amplifygen3')) throw Object.assign(new Error('Cannot find module ' + specifier), { code: 'MODULE_NOT_FOUND' });
					return next(specifier, context);
				},
			});
			const core = await import('@aws-cdk-blocks/core/cdk');
			const blocks = await import('aws-cdk-blocks/cdk');
			if (typeof core.AmplifyHosting !== 'function' || blocks.AmplifyHosting !== core.AmplifyHosting) throw new Error('AmplifyHosting is not exported from both');
			const cdk = await import('aws-cdk-lib');
			const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '111122223333', region: 'us-east-2' } });
			try {
				new core.AmplifyHosting(stack, 'Hosting', { root: ${JSON.stringify(root)} });
				throw new Error('constructed without aws-amplifygen3');
			} catch (e) {
				if (!/AmplifyHosting needs aws-cdk-lib 2\.279\.0 or later/.test(String(e?.message))) throw e;
			}
			console.log('OK');
		`;
		const r = spawnSync(process.execPath, ['--conditions=cdk', '--input-type=module', '-e', script], { cwd: process.cwd(), encoding: 'utf-8' });
		assert.strictEqual(r.stdout.trim(), 'OK', r.stderr);
	});

	test('synthesized without credentials (no account), the stack warns that the site is not trusted, and records no account', () => {
		const prev = process.env.CDK_DEFAULT_ACCOUNT;
		delete process.env.CDK_DEFAULT_ACCOUNT;
		try {
			const app = new cdk.App({ context: known() });
			const stack = new cdk.Stack(app, 'S', { env: { region: 'us-east-2' } });
			(stack as unknown as Record<symbol, unknown>)[Symbol.for('blocks:BackendRoot')] = true;
			const site = new AmplifyHosting(stack, 'Hosting', { root });
			assert.strictEqual(site.url, '');
			Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('no AWS account'));
			const meta = stack.node.findChild('Hosting').node.metadata.find((m) => m.type === SITE_METADATA_TYPE)?.data as { account?: string; contextKey: string };
			assert.strictEqual(meta.account, undefined);
			assert.ok(!meta.contextKey.includes('unknown-account'), meta.contextKey);
		} finally {
			if (prev === undefined) delete process.env.CDK_DEFAULT_ACCOUNT;
			else process.env.CDK_DEFAULT_ACCOUNT = prev;
		}
	});
});
