// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { AmplifySiteSpec } from '../amplify/site-spec.js';
import {
	amplifyAppExistsHint,
	amplifyPlanHint,
	checkCustomEnvironmentPlan,
	keptSitesNote,
	contextAccountRefusal,
	type DeployWithSitesSteps,
	deployWithSites,
	runSiteStep,
	SiteOriginChangedError,
	type SiteStepResult,
	siteOnlyStep,
	lookUpBeforeDeploy,
	stackMissing,
	readDeployedSites,
	otherStackAccount,
} from './amplify-deploy-step.js';
import type { SiteDeployOptions, SiteDeployResult } from './amplify-site.js';
import { collectSource } from './amplify-source.js';
import { amplifyDestroyPreflight, variablesRemovedNote, siteAfterDestroy } from './destroy.js';
import { contextRecords, ownedVariable, type SiteApi } from './amplify-site.js';
import type { AmplifySiteMetadata } from '../amplify/site-spec.js';

const site = (o: Partial<AmplifySiteSpec> = {}): AmplifySiteSpec => ({
	v: 1,
	account: '111122223333',
	region: 'us-east-2',
	app: 'my-site',
	environment: 'production',
	root: '.',
	exclude: [],
	onExternalDeployment: 'fail',
	allowGitDeploys: false,
	existingApp: false,
	manageVariables: false,
	variables: {},
	contextKey: 'cdk-blocks:amplify:111122223333:us-east-2:my-site:production',
	url: '',
	...o,
});
const outputs = (o: Partial<AmplifySiteSpec> = {}) => ({ ApiUrl: 'https://api.example.com/', HostingAmplifySite1A2B3C4D: JSON.stringify(site(o)) });
const doc = (groups: Record<string, Record<string, string>>) => JSON.stringify(groups);

/** The orchestration with recorded calls. `changed` is what each site step reports. */
function steps(o: { changed?: boolean[]; primary?: boolean; groups?: Record<string, Record<string, string>> } = {}) {
	const calls: string[] = [];
	const changed = [...(o.changed ?? [false])];
	const s: DeployWithSitesSteps = {
		synthAndDeploy: async (generateClient) => {
			calls.push(`deploy client=${generateClient}`);
			return doc(o.groups ?? { 'app-prod': outputs() });
		},
		siteStep: async (stack): Promise<SiteStepResult> => {
			calls.push(`site ${stack}`);
			return { hostingUrl: 'https://my-site.amplify.app', contextChanged: changed.shift() ?? false };
		},
		record: () => calls.push('record'),
		primary: o.primary ?? true,
		log: () => {},
	};
	return { s, calls };
}

describe('npm run deploy with Amplify sites', () => {
	test("an environment's first deploy (a new URL) deploys the stack again, and records each backend deploy", async () => {
		const { s, calls } = steps({ changed: [true] });
		const r = await deployWithSites(s);
		assert.deepStrictEqual(calls, ['deploy client=true', 'record', 'site app-prod', 'deploy client=false', 'record']);
		assert.strictEqual(r.siteUrl, 'https://my-site.amplify.app');
	});

	test('a known URL: one backend deploy, then the site', async () => {
		const { s, calls } = steps();
		await deployWithSites(s);
		assert.deepStrictEqual(calls, ['deploy client=true', 'record', 'site app-prod']);
	});

	test("another Amplify environment's deploy leaves production's records alone", async () => {
		const { s, calls } = steps({ changed: [true], primary: false });
		await deployWithSites(s);
		assert.ok(!calls.includes('record'), calls.join('; '));
		assert.strictEqual(calls.filter((c) => c.startsWith('deploy')).length, 2);
	});

	test('an app without an Amplify site has no site step', async () => {
		const { s, calls } = steps({ groups: { 'app-prod': { ApiUrl: 'x' } } });
		await deployWithSites(s);
		assert.deepStrictEqual(calls, ['deploy client=true', 'record']);
	});

	test("a site in another stack than the backend's is refused", async () => {
		const { s } = steps({ groups: { 'app-prod': { ApiUrl: 'x' }, other: { HostingAmplifySite1A2B3C4D: JSON.stringify(site()) } } });
		await assert.rejects(deployWithSites(s), /declare AmplifyHosting in that stack/);
	});

	test('sites the stack no longer declares get their variables removed', async () => {
		const { s } = steps();
		const dropped: string[] = [];
		s.previousSites = [site({ app: 'old-app', existingApp: true, manageVariables: true })];
		s.removeDropped = async (previous, current) => {
			dropped.push(...previous.map((p) => p.app), ...current.map((c) => `now ${c.app}`));
		};
		await deployWithSites(s);
		assert.deepStrictEqual(dropped, ['old-app', 'now my-site']);
	});

	test('a new appName or a removed AmplifyHosting says the old app was kept and still serves, with the command to delete it', async () => {
		const old = site({ app: 'old-site', kept: true, url: 'https://old-site.amplify.app' });
		const note = keptSitesNote([old], [site({ app: 'new-site', kept: true })]).join('\n');
		assert.match(note, /no longer deploys the Amplify app old-site, so it kept it.*still serves its last site at https:\/\/old-site.amplify.app/);
		assert.match(note, /aws amplifygen3 app delete --app old-site --region us-east-2/);
		assert.match(keptSitesNote([site({ app: 'old-site', environment: 'staging', kept: true })], []).join('\n'), /env delete --env staging --app old-site/);
		// The same app, an app it doesn't own, preview, or the DESTROY opt-out: nothing to say.
		assert.deepStrictEqual(keptSitesNote([old], [old]), []);
		for (const o of [{ existingApp: true }, { environment: 'preview' }, { kept: false }]) assert.deepStrictEqual(keptSitesNote([{ ...old, ...o }], []), []);
		// Through the deploy, after cdk deploy.
		const { s } = steps();
		const lines: string[] = [];
		s.log = (l) => lines.push(l);
		s.previousSites = [old];
		await deployWithSites(s);
		assert.ok(lines.some((l) => /no longer deploys the Amplify app old-site/.test(l)), lines.join('\n'));
	});

	test("the dropped targets are cleaned up right after cdk deploy, before the new site builds, which a cancel can stop (799)", async () => {
		const { s, calls } = steps();
		s.siteStep = async () => {
			calls.push('site build');
			// A Ctrl-C or CI cancel during B's build: the process ends here.
			throw new Error("B's build was cancelled");
		};
		const dropped: string[] = [];
		s.previousSites = [site({ app: 'app-a', existingApp: true, manageVariables: true })];
		s.removeDropped = async (previous) => {
			calls.push('clean');
			dropped.push(...previous.map((p) => p.app));
		};
		await assert.rejects(deployWithSites(s), /B's build was cancelled/);
		assert.deepStrictEqual(dropped, ['app-a']);
		assert.deepStrictEqual(calls, ['deploy client=true', 'record', 'clean', 'site build']);
		// A failed cdk deploy changed nothing: nothing is cleaned up.
		const failed = steps();
		failed.s.synthAndDeploy = async () => {
			throw new Error('cdk deploy failed');
		};
		failed.s.previousSites = s.previousSites;
		const none: string[] = [];
		failed.s.removeDropped = async (previous) => {
			none.push(...previous.map((p) => p.app));
		};
		await assert.rejects(deployWithSites(failed.s), /cdk deploy failed/);
		assert.deepStrictEqual(none, []);
	});

	test('with "output": "." the cloud assembly is never uploaded with a site at the project root', async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-outdot-'));
		try {
			let excludes: readonly string[] = [];
			const deploy = async (_s: AmplifySiteSpec, o: { extraExcludes?: readonly string[] }): Promise<SiteDeployResult> => {
				excludes = o.extraExcludes ?? [];
				return { url: 'https://my-site.amplify.app', domains: [], deploymentId: 'd1', warnings: [] };
			};
			await runSiteStep({ projectRoot: dir, stack: 'app-prod', outputs: outputs({ url: 'https://my-site.amplify.app' }), apis: () => ({ destroy() {} }) as never, account: '111122223333', log: () => {}, deploy: deploy as never, outputDir: dir });
			for (const f of ['package.json', 'page.js', 'manifest.json', 'tree.json', 'cdk.out', 'app-prod.template.json', 'app-prod.assets.json', 'app-prod.metadata.json', 'app-prod.blocks-iam.json', 'synth.lock', 'read.1234.lock']) fs.writeFileSync(join(dir, f), '{}');
			fs.mkdirSync(join(dir, 'asset.0123abcd'));
			fs.writeFileSync(join(dir, 'asset.0123abcd', 'index.js'), 'x');
			fs.mkdirSync(join(dir, 'assembly-Stage1'));
			fs.writeFileSync(join(dir, 'assembly-Stage1', 'manifest.json'), '{}');
			// A nested stage's assembly is a directory; a site file named assembly-* is kept.
			fs.writeFileSync(join(dir, 'assembly-notes.md'), 'x');
			fs.mkdirSync(join(dir, 'lib'));
			fs.writeFileSync(join(dir, 'lib', 'manifest.json'), '{}');
			assert.deepStrictEqual(collectSource(dir, [], () => {}, excludes).map((f) => f.name), ['assembly-notes.md', 'lib/manifest.json', 'package.json', 'page.js']);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("preview's role is recorded by the site step as soon as Amplify returns it, even when the first build then fails (780)", async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-role-'));
		const key = 'cdk-blocks:amplify:111122223333:us-east-2:my-site:preview';
		try {
			const lines: string[] = [];
			const role = 'arn:aws:iam::111122223333:role/preview';
			const deploy = async (_s: AmplifySiteSpec, o: SiteDeployOptions): Promise<SiteDeployResult> => {
				o.onEnvironment?.({ roleArn: role });
				return { url: 'https://preview.my-site.amplify.app', domains: [], deploymentId: 'd1', warnings: [], roleArn: role };
			};
			const failing = async (_s: AmplifySiteSpec, o: SiteDeployOptions): Promise<SiteDeployResult> => {
				o.onEnvironment?.({ roleArn: role });
				throw new Error('The Amplify build of deployment d1 failed');
			};
			const run = (o: Partial<AmplifySiteSpec>, d: typeof deploy = deploy) =>
				runSiteStep({ projectRoot: dir, stack: 'app-env-preview', outputs: outputs({ url: 'https://preview.my-site.amplify.app', contextKey: key, ...o }), apis: () => ({ destroy() {} }) as never, account: '111122223333', log: (l) => lines.push(l), deploy: d as never });
			await assert.rejects(run({ environment: 'preview' }, failing), /build of deployment d1 failed/);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')), { [key]: { roleArn: role } });
			assert.ok(lines.some((l) => /Recorded the environment's role/.test(l)), lines.join('\n'));
			fs.rmSync(join(dir, 'cdk.context.json'));
			assert.strictEqual((await run({ environment: 'preview' })).contextChanged, false);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')), { [key]: { roleArn: role } });
			// Production's own role is the stack's: nothing to record.
			fs.rmSync(join(dir, 'cdk.context.json'));
			await run({ contextKey: key.replace(/preview$/, 'production') });
			assert.strictEqual(fs.existsSync(join(dir, 'cdk.context.json')), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an assembly synthesized for one account and deployed with another's credentials deploys no site and records nothing under the first's key (672)", async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-promote-'));
		try {
			// Synthesized once with staging's credentials (S), promoted to prod (P): the key names S.
			const keyS = 'cdk-blocks:amplify:111122223333:us-east-2:my-site:production';
			const deployed: string[] = [];
			const deploy = async (s: AmplifySiteSpec, o: SiteDeployOptions): Promise<SiteDeployResult> => {
				deployed.push(s.app);
				o.onEnvironment?.({ roleArn: 'arn:aws:iam::444455556666:role/prod' });
				return { url: 'https://prod.my-site.amplify.app', domains: [], deploymentId: 'd1', warnings: [] };
			};
			const base = { projectRoot: dir, stack: 'app-prod', apis: () => ({ destroy() {} }) as never, log: () => {}, deploy: deploy as never };
			await assert.rejects(
				runSiteStep({ ...base, account: '444455556666', outputs: outputs({ account: undefined, contextKey: keyS }) }),
				/synthesized for account 111122223333, but this deploy runs with credentials for account 444455556666, so nothing was recorded.*trusts account 111122223333's site.*sign-in redirects to the other site.*The site wasn't deployed\./s,
			);
			assert.strictEqual(fs.existsSync(join(dir, 'cdk.context.json')), false);
			// Refused before the upload: account P's site isn't built and made live first.
			assert.deepStrictEqual(deployed, []);
			// An existing app's role is not recorded under S's key either.
			await assert.rejects(runSiteStep({ ...base, account: '444455556666', outputs: outputs({ account: undefined, contextKey: keyS, existingApp: true }) }), /The site wasn't deployed/);
			assert.strictEqual(fs.existsSync(join(dir, 'cdk.context.json')), false);
			assert.deepStrictEqual(deployed, []);
			// Credentials whose account can't be verified: deployed (it may be the right account), but the new URL isn't recorded under S's key.
			await assert.rejects(runSiteStep({ ...base, account: undefined, outputs: outputs({ account: undefined, contextKey: keyS }) }), /couldn't be verified.*nothing was recorded/s);
			assert.deepStrictEqual(deployed, ['my-site']);
			assert.strictEqual(fs.existsSync(join(dir, 'cdk.context.json')), false);
			// The same account: recorded.
			await runSiteStep({ ...base, account: '111122223333', outputs: outputs({ account: undefined, contextKey: keyS }) });
			assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8'))), [keyS]);
			assert.match(contextAccountRefusal(site({ contextKey: keyS }), undefined) ?? '', /couldn't be verified/);
			assert.strictEqual(contextAccountRefusal(site({ contextKey: '' }), '444455556666'), undefined);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a stack that pins an account is refused when the credentials\' account is unknown; one that pins none is not', async () => {
		const deploy = async (): Promise<SiteDeployResult> => ({ url: 'https://my-site.amplify.app', domains: [], deploymentId: 'd1', warnings: [] });
		const base = { projectRoot: '.', stack: 'app-prod', apis: () => ({ destroy() {} }) as never, account: undefined, log: () => {}, deploy: deploy as never };
		await assert.rejects(runSiteStep({ ...base, outputs: outputs({ url: 'https://my-site.amplify.app' }) }), /account 111122223333, but the account of the credentials .* couldn't be verified/);
		await runSiteStep({ ...base, outputs: outputs({ account: undefined, url: 'https://my-site.amplify.app' }) });
		// Synthesized without an account (no context key): nothing is recorded, and the step says so instead of claiming it was.
		const lines: string[] = [];
		const noKey = await runSiteStep({ ...base, log: (l: string) => lines.push(l), outputs: outputs({ account: undefined, contextKey: '' }) });
		assert.strictEqual(noKey.contextChanged, false);
		assert.strictEqual(noKey.untrusted, true);
		assert.ok(lines.some((l) => /synthesized without an AWS account/.test(l)), lines.join('\n'));
		// Before cdk deploy, from the assembly.
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-pinned-'));
		try {
			const meta = (o: Partial<AmplifySiteMetadata>): AmplifySiteMetadata => ({ account: '111122223333', region: 'us-east-2', app: 'my-site', environment: 'production', contextKey: 'k', mustExist: false, existingApp: false, ...o });
			const assembly = (m: AmplifySiteMetadata) =>
				fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ artifacts: { S: { type: 'aws:cloudformation:stack', metadata: { '/S/Hosting': [{ type: 'cdk-blocks:amplify-site', data: m }] } } } }));
			assembly(meta({ accountPinned: true }));
			await assert.rejects(lookUpBeforeDeploy(dir, dir, () => ({ destroy() {} }) as never, undefined), /couldn't be verified/);
			assembly(meta({ accountPinned: true }));
			await assert.rejects(lookUpBeforeDeploy(dir, dir, () => ({ destroy() {} }) as never, '999999999999'), /runs with credentials for account 999999999999/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('--site-only fails, with what to do, when the deployed stack does not trust the site yet', async () => {
		const siteStep = async (): Promise<SiteStepResult> => ({ hostingUrl: 'https://my-site.amplify.app', contextChanged: true });
		await assert.rejects(siteOnlyStep({ stack: 'app-prod', outputs: async () => outputs(), siteStep }), (e: Error) => e instanceof SiteOriginChangedError && /commit that file and run cdk deploy again/.test(e.message));
		const ok = await siteOnlyStep({ stack: 'app-prod', outputs: async () => outputs(), siteStep: async () => ({ hostingUrl: 'u', contextChanged: false }) });
		assert.strictEqual(ok.hostingUrl, 'u');
		await assert.rejects(siteOnlyStep({ stack: 'app-prod', outputs: async () => ({ ApiUrl: 'x' }), siteStep }), /declares no Amplify site/);
	});

	test('--site-only fails when the URL is known but the stack, synthesized without an account, still trusts only the placeholder (655)', async () => {
		// The external-hosting scaffold synthesized in a pipeline without credentials: an empty context key.
		const deploy = async (): Promise<SiteDeployResult> => ({ url: 'https://my-site.amplify.app', domains: [], deploymentId: 'd1', warnings: [] });
		const siteStep = (stack: string, o: Record<string, string>) =>
			runSiteStep({ projectRoot: '.', stack, outputs: o, apis: () => ({ destroy() {} }) as never, account: '111122223333', log: () => {}, deploy: deploy as never });
		await assert.rejects(
			siteOnlyStep({ stack: 'app-prod', outputs: async () => outputs({ account: undefined, contextKey: '' }), siteStep }),
			(e: Error) => e instanceof SiteOriginChangedError && /synthesized without an AWS account.*API refuses its requests/s.test(e.message),
		);
	});

	test('the site step refuses a stack in another account than the credentials', async () => {
		await assert.rejects(
			runSiteStep({ projectRoot: '.', stack: 'app-prod', outputs: outputs(), apis: () => ({}) as never, account: '999999999999', log: () => {} }),
			/in a stack of account 111122223333, but npm run deploy runs with credentials for account 999999999999/,
		);
	});

	test('the site step records a new URL or new custom domains, and excludes the CDK output directory under the site', async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-step-'));
		try {
			const seen: string[][] = [];
			const deploy = async (_s: AmplifySiteSpec, o: { extraExcludes?: readonly string[] }): Promise<SiteDeployResult> => {
				seen.push([...(o.extraExcludes ?? [])]);
				return { url: 'https://my-site.amplify.app', domains: ['https://www.example.com'], deploymentId: 'd1', warnings: [] };
			};
			const base = { projectRoot: dir, stack: 'app-prod', apis: () => ({ destroy() {} }) as never, account: '111122223333', log: () => {}, deploy: deploy as never };
			const first = await runSiteStep({ ...base, outputs: outputs(), outputDir: join(dir, 'infra-out') });
			assert.deepStrictEqual(first, { hostingUrl: 'https://www.example.com', contextChanged: true });
			assert.deepStrictEqual(seen[0], ['infra-out']);
			const ctx = JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8'));
			assert.deepStrictEqual(Object.values(ctx), [{ url: 'https://my-site.amplify.app', domains: ['https://www.example.com'] }]);
			const again = await runSiteStep({ ...base, outputs: outputs({ url: 'https://my-site.amplify.app', domains: ['https://www.example.com'] }), outputDir: join(dir, '..', 'elsewhere') });
			assert.strictEqual(again.contextChanged, false);
			assert.deepStrictEqual(seen[1], []);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a custom environment refused by the Basic plan's quota gets a plain explanation", () => {
		const hint = amplifyPlanHint('Resource handler returned message: "... (Service: AmplifyGen3, Status Code: 402) quotaCode L-591DCE19"') ?? '';
		assert.match(hint, /needs the Amplify Pro plan/);
		// RETAIN resources created before the refusal stay (the leftovers note names them): no claim otherwise (746).
		assert.doesNotMatch(hint, /Nothing else/);
		assert.strictEqual(amplifyPlanHint('some other failure'), undefined);
	});

	test("a custom environment on a plan that seems to allow none warns before cdk deploy and goes on, as does an unreadable quota (746)", async () => {
		const custom = { app: 'my-site', environment: 'staging', region: 'us-east-2', existingApp: false };
		const apiFor = (exists = false) => () => ({ getEnvironment: async () => (exists ? { gitTriggers: [] } : undefined) });
		const quotaCalls: string[] = [];
		const quota = (value: number | undefined) => async (region: string) => {
			quotaCalls.push(region);
			return value;
		};
		const warnings: string[] = [];
		const warn = (w: string) => warnings.push(w);
		// The Basic plan: 2 environments per app, production and preview.
		await checkCustomEnvironmentPlan(custom, apiFor(), quota(2), warn);
		assert.match(warnings.join('\n'), /may not allow the custom environment staging: quota L-591DCE19 is 2.*needs the Amplify Pro plan.*Deploying anyway/s);
		warnings.length = 0;
		await checkCustomEnvironmentPlan(custom, apiFor(), quota(10), warn);
		await checkCustomEnvironmentPlan(custom, apiFor(), quota(undefined), warn);
		assert.deepStrictEqual(warnings, []);
		await checkCustomEnvironmentPlan(custom, apiFor(), async () => {
			throw Object.assign(new Error('not authorized to perform: servicequotas:GetServiceQuota'), { name: 'AccessDeniedException' });
		}, warn);
		assert.match(warnings.join('\n'), /Could not check whether the Amplify plan allows the custom environment staging.*Deploying anyway/);
		// An environment that exists already, production, preview and an existing app: not checked.
		quotaCalls.length = 0;
		warnings.length = 0;
		await checkCustomEnvironmentPlan(custom, apiFor(true), quota(2), warn);
		for (const o of [{ environment: 'production' }, { environment: 'preview' }, { existingApp: true }]) await checkCustomEnvironmentPlan({ ...custom, ...o }, apiFor(), quota(2), warn);
		assert.deepStrictEqual(quotaCalls, []);
		assert.deepStrictEqual(warnings, []);
		// Through the lookup the deploy runs before cdk deploy.
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-plan-'));
		try {
			const meta: AmplifySiteMetadata = { account: '111122223333', region: 'us-east-2', app: 'my-site', environment: 'staging', contextKey: 'k', mustExist: false, existingApp: false };
			fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ artifacts: { S: { type: 'aws:cloudformation:stack', metadata: { '/S/Hosting': [{ type: 'cdk-blocks:amplify-site', data: meta }] } } } }));
			const apis = () => ({ destroy() {}, getEnvironment: async () => undefined }) as never;
			const seen: string[] = [];
			assert.strictEqual(await lookUpBeforeDeploy(dir, dir, apis, '111122223333', { environmentQuota: quota(2), warn: (w) => seen.push(w) }), false);
			assert.match(seen.join('\n'), /may not allow the custom environment staging/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// The app is this project's: its cdk.context.json records the site.
	const recordedHint = (text: string, sites: Parameters<typeof amplifyAppExistsHint>[1]) =>
		amplifyAppExistsHint(text, sites.map((x) => ({ ...x, contextKey: `key:${x.app}:${x.environment}` })), () => true);

	test("another project's app of the same name is never offered for deletion or takeover: only one this project recorded is", () => {
		const text = 'CREATE_FAILED | AWS::AmplifyGen3::App | Hosting/App Resource "shop" already exists (HandlerErrorCode: AlreadyExists)';
		const sites = [{ app: 'shop', environment: 'production', region: 'us-east-2', existingApp: false, contextKey: 'cdk-blocks:amplify:1:us-east-2:shop:production' }];
		const other = amplifyAppExistsHint(text, sites, () => false) ?? '';
		assert.match(other, /An Amplify app shop already exists in us-east-2, and this project has no record of deploying it.*Choose another appName/s);
		assert.doesNotMatch(other, /app delete|existingApp/);
		assert.match(amplifyAppExistsHint(text, sites) ?? '', /no record of deploying it/);
		assert.match(amplifyAppExistsHint(text, [{ ...sites[0], contextKey: '' }], () => true) ?? '', /no record of deploying it/);
		const keys: string[] = [];
		const mine = amplifyAppExistsHint(text, sites, (k) => (keys.push(k), true)) ?? '';
		assert.match(mine, /earlier npm run destroy.*app delete --app shop .*existingApp: true/s);
		assert.deepStrictEqual(keys, [sites[0].contextKey]);
		const env = amplifyAppExistsHint('AWS::AmplifyGen3::Environment | E Resource "shop|staging" already exists', [{ ...sites[0], environment: 'staging' }], () => false) ?? '';
		assert.match(env, /environment staging of shop already exists.*another environment name/s);
		assert.doesNotMatch(env, /env delete/);
	});

	test("contextRecords: the project recorded the site when cdk.context.json holds its URL under the key", () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-recorded-'));
		try {
			assert.strictEqual(contextRecords(dir, 'k'), false);
			fs.writeFileSync(join(dir, 'cdk.context.json'), JSON.stringify({ k: { url: 'https://shop.amplify.app' }, r: { roleArn: 'arn' } }));
			assert.strictEqual(contextRecords(dir, 'k'), true);
			assert.strictEqual(contextRecords(dir, 'r'), false);
			assert.strictEqual(contextRecords(dir, ''), false);
			fs.writeFileSync(join(dir, 'cdk.context.json'), '{not json');
			assert.strictEqual(contextRecords(dir, 'k'), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the hint matches what CloudFormation prints for a kept app: 'Resource \"<name>\" already exists'", () => {
		// The line cdk deploy printed in a live run (app cfnspike52 kept by a destroy, then deployed again).
		const line =
			'cfnspike52-18be0a-prod | 58/65 | 2:29:08 PM | CREATE_FAILED           | AWS::AmplifyGen3::App       | Hosting/App (HostingAppD21D0D36) ' +
			'Resource handler returned message: "Resource "cfnspike52" already exists" (RequestToken: c40e4057-671a-f370-fc32-2fc469757197, HandlerErrorCode: AlreadyExists)';
		const sites = [{ app: 'cfnspike52', environment: 'production', region: 'us-east-2', existingApp: false }];
		const hint = recordedHint(`some earlier line\n${line}\nmore`, sites) ?? '';
		assert.match(hint, /The Amplify app cfnspike52 already exists/);
		assert.match(hint, /aws amplifygen3 app delete --app cfnspike52 --region us-east-2/);
		// The same text in an error message, with escaped quotes.
		assert.match(recordedHint(JSON.stringify(line), sites) ?? '', /app delete --app cfnspike52 /);
		// An environment, and another resource type's "already exists" on another line: not an app.
		const env = [{ app: 'cfnspike52', environment: 'staging', region: 'us-east-2', existingApp: false }];
		assert.match(recordedHint('CREATE_FAILED | AWS::AmplifyGen3::Environment | Hosting/Env Resource "cfnspike52|staging" already exists', env) ?? '', /env delete --env staging --app cfnspike52/);
		assert.strictEqual(recordedHint('AWS::AmplifyGen3::App | Hosting/App CREATE_IN_PROGRESS\nAWS::S3::Bucket | B Resource "cfnspike52" already exists', sites), undefined);
	});

	test('a deploy that fails on an app or environment an earlier destroy kept says how to delete it or use it', () => {
		const sites = [
			{ app: 'my-site', environment: 'production', region: 'us-east-2', existingApp: false },
			{ app: 'my-site', environment: 'staging', region: 'us-east-2', existingApp: false },
		];
		const app = recordedHint("Resource handler returned message: \"Resource of type 'AWS::AmplifyGen3::App' with identifier 'my-site' already exists.\"", sites.slice(0, 1)) ?? '';
		assert.match(app, /The Amplify app my-site already exists: an earlier npm run destroy/);
		assert.match(app, /aws amplifygen3 app delete --app my-site --region us-east-2/);
		assert.match(app, /existingApp: true/);
		const env = recordedHint("Resource of type 'AWS::AmplifyGen3::Environment' with identifier 'my-site|staging' already exists.", sites) ?? '';
		assert.match(env, /aws amplifygen3 env delete --env staging --app my-site --region us-east-2/);
		// One name inside another (shop and shop2 in one stack): the hint names the app that exists, never the other.
		const two = [
			{ ...sites[0], app: 'shop' },
			{ ...sites[0], app: 'shop2' },
			{ ...sites[1], app: 'shop' },
			{ ...sites[1], app: 'shop-admin' },
		];
		assert.match(recordedHint("Resource of type 'AWS::AmplifyGen3::App' with identifier 'shop2' already exists.", two) ?? '', /app delete --app shop2 /);
		assert.strictEqual(recordedHint("Resource of type 'AWS::AmplifyGen3::App' with identifier 'shop2' already exists.", two.slice(0, 1)), undefined);
		assert.strictEqual(recordedHint("Resource of type 'AWS::AmplifyGen3::Environment' with identifier 'shop|staging' already exists.", two.filter((x) => x.app !== 'shop' || x.environment === 'production')), undefined);
		assert.match(recordedHint("Resource of type 'AWS::AmplifyGen3::Environment' with identifier 'shop-admin|staging' already exists.", two) ?? '', /--env staging --app shop-admin /);
		assert.strictEqual(recordedHint("Resource of type 'AWS::S3::Bucket' with identifier 'b' already exists.", sites), undefined);
		assert.strictEqual(recordedHint('some other failure', sites), undefined);
		// An app the stack doesn't create (existingApp) isn't named.
		assert.strictEqual(recordedHint("Resource of type 'AWS::AmplifyGen3::App' with identifier 'my-site' already exists.", [{ ...sites[0], existingApp: true }]), undefined);
	});

	test('destroy says what happened to the site', () => {
		assert.match(siteAfterDestroy(site({ url: 'https://my-site.amplify.app' })), /Deleted the Amplify app my-site with the stack: https:\/\/my-site.amplify.app no longer serves/);
		const kept = siteAfterDestroy(site({ kept: true, url: 'https://my-site.amplify.app' }));
		assert.match(kept, /The Amplify app my-site and its environments were kept.*Its site is still serving at https:\/\/my-site.amplify.app/);
		assert.match(kept, /\n   To delete the app with every environment in it: aws amplifygen3 app delete --app my-site --region us-east-2\n/);
		const env = siteAfterDestroy(site({ environment: 'staging', kept: true }));
		assert.match(env, /The Amplify environment staging of my-site was kept/);
		assert.match(env, /To delete it: aws amplifygen3 env delete --env staging --app my-site --region us-east-2/);
		assert.match(siteAfterDestroy(site({ existingApp: true, url: 'u' })), /existing Amplify app my-site keeps serving its production site at u/);
		assert.match(siteAfterDestroy(site({ environment: 'preview' })), /belongs to the production stack/);
	});

	describe('npm run destroy', () => {
		const meta = (o: Partial<AmplifySiteMetadata> = {}): AmplifySiteMetadata => ({
			account: '111122223333',
			region: 'us-east-2',
			app: 'my-site',
			environment: 'production',
			contextKey: 'k',
			mustExist: false,
			existingApp: false,
			kept: true,
			...o,
		});
		const denied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:DescribeStacks'), { name: 'AccessDenied' }));
		const noApis = () => {
			throw new Error('no Amplify call expected');
		};
		const base = (o: Partial<Parameters<typeof amplifyDestroyPreflight>[0]> = {}) => ({
			stack: 'app-1a2b-prod',
			inAccount: true,
			assemblySites: [meta()],
			exists: async () => true as boolean | undefined,
			readOutputs: async () => outputs({ kept: true }),
			apis: noApis as never,
			log: () => {},
			warn: () => {},
			...o,
		});

		test("production's destroy is never refused, whatever it can or can't read: the stack keeps the app with its environments (709, 720)", async () => {
			// 709: another project's preview stack deploys into this app's preview. 720: Amplify can't be
			// listed and staging was made by the CLI. Neither is looked for: the app is kept (DeletionPolicy
			// Retain, see amplify-hosting.test.ts), so the destroy deletes no environment.
			assert.deepStrictEqual(await amplifyDestroyPreflight(base()), [site({ kept: true })]);
			const warnings: string[] = [];
			assert.deepStrictEqual(
				(await amplifyDestroyPreflight(base({ readOutputs: denied, exists: async () => undefined, warn: (w) => warnings.push(w) }))).map((x) => x.app),
				['my-site'],
			);
			assert.match(warnings.join('\n'), /using the ones the CDK app declares/);
			// AmplifyHosting removed from the code, the outputs unreadable, or another account: still no refusal.
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ assemblySites: [], readOutputs: denied })), []);
			assert.deepStrictEqual((await amplifyDestroyPreflight(base({ inAccount: false }))).map((x) => x.app), ['my-site']);
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ exists: async () => false })), []);
		});

		test('a destroy that fails after removing the variables names the keys it removed and says npm run deploy restores them', () => {
			assert.strictEqual(variablesRemovedNote([]), undefined);
			assert.strictEqual(variablesRemovedNote([{ site: site({ environment: 'preview' }), keys: [] }]), undefined);
			assert.match(
				variablesRemovedNote([{ site: site({ environment: 'preview' }), keys: ['BLOCKS_API_URL'] }]) ?? '',
				/BLOCKS_API_URL on preview of my-site.*npm run deploy to keep the stack and restore them/,
			);
		});

		test("the stack's variables are removed before cdk destroy, and a key that can't be named with the command to remove it", async () => {
			const record = ownedVariable('app-1a2b-env-preview');
			const vars: Record<string, string> = { BLOCKS_API_URL: 'u', BLOCKS_PLATFORM_ENV: 'preview', [record]: 'BLOCKS_API_URL BLOCKS_PLATFORM_ENV' };
			const api: Partial<SiteApi> & { destroy(): void } = {
				destroy() {},
				getEnvironment: async () => ({ gitTriggers: [] }),
				listVariables: async () => ({ ...vars }),
				deleteVariables: async (_a, _e, keys) => {
					if (keys.includes('BLOCKS_API_URL')) throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
					for (const k of keys) delete vars[k];
					return keys;
				},
			};
			const warnings: string[] = [];
			const removed: { site: AmplifySiteSpec; keys: string[] }[] = [];
			const preview = { environment: 'preview', manageVariables: true };
			await amplifyDestroyPreflight(
				base({
					stack: 'app-1a2b-env-preview',
					assemblySites: [meta({ environment: 'preview' })],
					readOutputs: async () => outputs(preview),
					apis: () => api as never,
					warn: (w) => warnings.push(w),
					removed,
				}),
			);
			assert.deepStrictEqual(removed.map((r) => r.keys), [['BLOCKS_PLATFORM_ENV']]);
			assert.deepStrictEqual(Object.keys(vars).sort(), ['BLOCKS_API_URL', record].sort());
			// With the outputs unreadable, the sites the code declares are used: the variables are still removed.
			vars.BLOCKS_PLATFORM_ENV = 'preview';
			const left = await amplifyDestroyPreflight(
				base({ stack: 'app-1a2b-env-preview', assemblySites: [meta({ environment: 'preview' })], readOutputs: denied, apis: () => api as never }),
			);
			assert.deepStrictEqual(left.map((x) => x.environment), ['preview']);
			assert.ok(!('BLOCKS_PLATFORM_ENV' in vars), Object.keys(vars).join(', '));
			assert.match(warnings.join('\n'), /aws amplifygen3 var unset BLOCKS_API_URL --app my-site --env preview --region us-east-2/);
			assert.match(warnings.join('\n'), new RegExp(`var unset ${record} `));
		});
	});

	describe('changing or removing the app is deployed, not refused', () => {
		const meta = (app: string, o: Partial<AmplifySiteMetadata> = {}): AmplifySiteMetadata => ({
			account: '111122223333', region: 'us-east-2', app, environment: 'production', contextKey: 'k', mustExist: false, existingApp: false, kept: true, ...o,
		});
		const assembly = (dir: string, sites: AmplifySiteMetadata[], stackName = 'app-1a2b-prod') =>
			fs.writeFileSync(
				join(dir, 'manifest.json'),
				JSON.stringify({ artifacts: { S: { type: 'aws:cloudformation:stack', properties: { stackName }, metadata: { '/S/Hosting': sites.map((data) => ({ type: 'cdk-blocks:amplify-site', data })) } } } }),
			);
		const noLookups = () => {
			throw new Error('no lookup expected');
		};

		test('a new appName, a removed AmplifyHosting or a custom stackName: the lookup goes ahead, and the kept app is what protects the other environments (619, 760)', async () => {
			const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-removed-'));
			try {
				// 619: the backend deployed under a custom stackName, AmplifyHosting removed.
				assembly(dir, [], 'my-custom-name');
				assert.strictEqual(await lookUpBeforeDeploy(dir, dir, noLookups, '111122223333'), false);
				// 760: a production-only app renamed (or moved to Hosting): nothing to refuse.
				const apis = () => ({ destroy() {}, getEnvironment: async () => undefined }) as never;
				assembly(dir, [meta('new-name', { contextKey: '' })]);
				assert.strictEqual(await lookUpBeforeDeploy(dir, dir, apis, '111122223333'), false);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		test("an identity without DescribeStacks deploys: the outputs are read for the cleanup only, through the CDK deploy role too (631)", async () => {
			const denied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:DescribeStacks'), { name: 'AccessDenied' }));
			const viaRole = async () => outputs({ app: 'old', existingApp: true, manageVariables: true });
			assert.deepStrictEqual((await readDeployedSites({ stack: 'app-1a2b-prod', readOutputs: [denied, viaRole] }))?.map((x) => x.app), ['old']);
			// Every way denied: unknown, and the deploy goes on (no throw).
			assert.strictEqual(await readDeployedSites({ stack: 'app-1a2b-prod', readOutputs: [denied, denied] }), undefined);
			const missing = () => Promise.reject(Object.assign(new Error('Stack with id app-1a2b-prod does not exist'), { name: 'ValidationError' }));
			assert.deepStrictEqual(await readDeployedSites({ stack: 'app-1a2b-prod', readOutputs: [missing, viaRole] }), []);
			assert.deepStrictEqual(await readDeployedSites({ stack: undefined, readOutputs: [denied] }), []);
			assert.strictEqual(stackMissing(Object.assign(new Error('not authorized'), { name: 'AccessDenied' })), false);
		});

		test("a stack pinned to another account is read there, through its deploy role only, not as missing in the credentials' account", () => {
			assert.strictEqual(otherStackAccount({ account: '222233334444' }, '111122223333'), '222233334444');
			assert.strictEqual(otherStackAccount({ account: '222233334444' }, undefined), '222233334444');
			assert.strictEqual(otherStackAccount({ account: '111122223333' }, '111122223333'), undefined);
			assert.strictEqual(otherStackAccount({}, '111122223333'), undefined);
		});
	});
});
