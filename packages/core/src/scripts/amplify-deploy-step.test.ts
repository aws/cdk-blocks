// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { AmplifySiteSpec } from '../amplify/site-spec.js';
import {
	amplifyPlanHint,
	appRenameRefusal,
	type DeployWithSitesSteps,
	deployWithSites,
	runSiteStep,
	SiteOriginChangedError,
	type SiteStepResult,
	siteOnlyStep,
	lookUpBeforeDeploy,
	stackMissing,
	unreadableDeployedStack,
	mayOwnAmplifyApp,
	readDeployedSites,
	retryOnThrottle,
	deployedTemplateOwnsApp,
} from './amplify-deploy-step.js';
import type { SiteDeployResult } from './amplify-site.js';
import { amplifyDestroyPreflight, variablesRemovedNote, productionDestroyBlockers, productionDestroyRefusal, siteAfterDestroy } from './destroy.js';
import { ownedVariable, type SiteApi } from './amplify-site.js';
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

	test('--site-only fails, with what to do, when the deployed stack does not trust the site yet', async () => {
		const siteStep = async (): Promise<SiteStepResult> => ({ hostingUrl: 'https://my-site.amplify.app', contextChanged: true });
		await assert.rejects(siteOnlyStep({ stack: 'app-prod', outputs: async () => outputs(), siteStep }), (e: Error) => e instanceof SiteOriginChangedError && /commit that file and run cdk deploy again/.test(e.message));
		const ok = await siteOnlyStep({ stack: 'app-prod', outputs: async () => outputs(), siteStep: async () => ({ hostingUrl: 'u', contextChanged: false }) });
		assert.strictEqual(ok.hostingUrl, 'u');
		await assert.rejects(siteOnlyStep({ stack: 'app-prod', outputs: async () => ({ ApiUrl: 'x' }), siteStep }), /declares no Amplify site/);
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
		assert.match(amplifyPlanHint('Resource handler returned message: "... (Service: AmplifyGen3, Status Code: 402) quotaCode L-591DCE19"') ?? '', /needs the Amplify Pro plan/);
		assert.strictEqual(amplifyPlanHint('some other failure'), undefined);
	});

	test('destroy says what happened to the site', () => {
		assert.match(siteAfterDestroy(site({ url: 'https://my-site.amplify.app' })), /Deleted the Amplify app my-site with the stack: https:\/\/my-site.amplify.app no longer serves/);
		assert.match(siteAfterDestroy(site({ kept: true, url: 'u' })), /Kept \(removalPolicy RETAIN\).*\n.*aws amplifygen3 app delete --app my-site --region us-east-2/);
		assert.match(siteAfterDestroy(site({ environment: 'staging', kept: true })), /aws amplifygen3 env delete --env staging --app my-site/);
		assert.match(siteAfterDestroy(site({ existingApp: true, url: 'u' })), /existing Amplify app my-site keeps serving its production site at u/);
		assert.match(siteAfterDestroy(site({ environment: 'preview' })), /belongs to the production stack/);
	});

	test("destroying production waits for the other environments' stacks, which would lose their environments with the app", () => {
		assert.strictEqual(productionDestroyBlockers('app-1a2b-prod', []), undefined);
		const m = productionDestroyBlockers('app-1a2b-prod', ['app-1a2b-env-preview', 'app-1a2b-env-staging']) ?? '';
		assert.match(m, /these environments still have their stacks: app-1a2b-env-preview, app-1a2b-env-staging/);
		assert.match(m, /Nothing was deleted/);
		assert.match(m, /\n  BLOCKS_AMPLIFY_ENV=preview npm run destroy\n  BLOCKS_AMPLIFY_ENV=staging npm run destroy$/);
	});

	test("production's destroy checks the other environments' stacks even when the outputs couldn't be read", async () => {
		let listed = 0;
		const listEnvStacks = async () => {
			listed++;
			return ['app-1a2b-env-preview'];
		};
		const base = { productionStack: 'app-1a2b-prod', listEnvStacks };
		assert.match((await productionDestroyRefusal({ ...base, sites: undefined })) ?? '', /BLOCKS_AMPLIFY_ENV=preview npm run destroy/);
		assert.match((await productionDestroyRefusal({ ...base, sites: [site()] })) ?? '', /still has its stack/);
		// An existing app, a kept one, or no Amplify site: the app isn't deleted, so nothing is listed.
		listed = 0;
		for (const sites of [[site({ existingApp: true })], [site({ kept: true })], []]) {
			assert.strictEqual(await productionDestroyRefusal({ ...base, sites }), undefined);
		}
		assert.strictEqual(listed, 0);
	});

	test('without permission to list stacks, production\'s destroy refuses and names cloudformation:ListStacks', async () => {
		const denied = async (): Promise<string[]> => {
			throw Object.assign(new Error('User: x is not authorized to perform: cloudformation:ListStacks'), { name: 'AccessDenied' });
		};
		const m = (await productionDestroyRefusal({ productionStack: 'app-1a2b-prod', sites: [site()], listEnvStacks: denied })) ?? '';
		assert.match(m, /^Nothing was deleted\./);
		assert.match(m, /Allow cloudformation:ListStacks/);
		const other = async (): Promise<string[]> => {
			throw new Error('socket hang up');
		};
		assert.match((await productionDestroyRefusal({ productionStack: 'app-1a2b-prod', sites: undefined, listEnvStacks: other })) ?? '', /listing the stacks failed: socket hang up/);
	});

	describe("production's destroy when a lookup fails", () => {
		const meta = (o: Partial<AmplifySiteMetadata> = {}): AmplifySiteMetadata => ({
			account: '111122223333',
			region: 'us-east-2',
			app: 'my-site',
			environment: 'production',
			contextKey: 'k',
			mustExist: false,
			existingApp: false,
			kept: false,
			...o,
		});
		const denied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:DescribeStacks'), { name: 'AccessDenied' }));
		const noApis = () => {
			throw new Error('no Amplify call expected');
		};
		const base = (o: Partial<Parameters<typeof amplifyDestroyPreflight>[0]> = {}) => ({
			stack: 'app-1a2b-prod',
			inAccount: true,
			account: '111122223333',
			primary: true,
			assemblySites: [meta()],
			exists: async () => true as boolean | undefined,
			readOutputs: async () => outputs(),
			listEnvStacks: async () => ['app-1a2b-env-preview'],
			mayOwnApp: () => false,
			apis: noApis as never,
			log: () => {},
			warn: () => {},
			...o,
		});

		test('DescribeStacks denied (the stack may exist, its outputs unreadable): the guard still refuses', async () => {
			await assert.rejects(amplifyDestroyPreflight(base({ exists: async () => undefined, readOutputs: denied })), /BLOCKS_AMPLIFY_ENV=preview npm run destroy/);
			await assert.rejects(amplifyDestroyPreflight(base({ readOutputs: denied })), /still has its stack/);
		});

		test('the deployed stack owns the app but the code no longer says so, or the other way round: still refused', async () => {
			await assert.rejects(amplifyDestroyPreflight(base({ assemblySites: [] })), /still has its stack/);
			await assert.rejects(amplifyDestroyPreflight(base({ readOutputs: async () => ({ ApiUrl: 'x' }) })), /still has its stack/);
		});

		test('the outputs are unreadable and the code no longer has a stack-owned production site, but the app may own one: the guard still refuses', async () => {
			for (const assemblySites of [[], [meta({ existingApp: true })], [meta({ environment: 'staging' })]]) {
				await assert.rejects(amplifyDestroyPreflight(base({ assemblySites, readOutputs: denied, mayOwnApp: () => true })), /BLOCKS_AMPLIFY_ENV=preview npm run destroy/);
			}
			// No environment stacks: the destroy goes ahead.
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ assemblySites: [], readOutputs: denied, mayOwnApp: () => true, listEnvStacks: async () => [] })), []);
		});

		test("a plain Hosting or API-only app's destroy goes ahead when DescribeStacks and ListStacks are both denied", async () => {
			const listDenied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:ListStacks'), { name: 'AccessDenied' }));
			const none = base({ assemblySites: [], exists: async () => undefined, readOutputs: denied, listEnvStacks: listDenied });
			assert.deepStrictEqual(await amplifyDestroyPreflight(none), []);
			// The same with the signals saying it may own an app: refused, naming the permission.
			await assert.rejects(amplifyDestroyPreflight({ ...none, mayOwnApp: () => true }), /Allow cloudformation:ListStacks/);
		});

		test('a fresh checkout with no local record: the deployed template decides the destroy too, and if unreadable it goes ahead', async () => {
			const listDenied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:ListStacks'), { name: 'AccessDenied' }));
			const fresh = base({ assemblySites: [], readOutputs: denied });
			await assert.rejects(amplifyDestroyPreflight({ ...fresh, templateOwnsApp: async () => true }), /still has its stack/);
			assert.deepStrictEqual(await amplifyDestroyPreflight({ ...fresh, templateOwnsApp: async () => false, listEnvStacks: listDenied }), []);
			assert.deepStrictEqual(await amplifyDestroyPreflight({ ...fresh, templateOwnsApp: async () => undefined, listEnvStacks: listDenied }), []);
			// In another account the destroy makes no AWS call of its own, so the template isn't read there.
			const away = base({ inAccount: false, assemblySites: [] });
			assert.deepStrictEqual(
				await amplifyDestroyPreflight({ ...away, templateOwnsApp: async () => { throw new Error('read the template in another account'); } }),
				[],
			);
		});

		test('in another account, with AmplifyHosting removed from the code, the destroy is refused when the app may own one', async () => {
			await assert.rejects(amplifyDestroyPreflight(base({ inAccount: false, assemblySites: [], mayOwnApp: () => true })), /isn't in the account these credentials are for/);
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ inAccount: false, assemblySites: [] })), []);
		});

		test('a throttled read is tried once more before the destroy refuses', async () => {
			let calls = 0;
			const throttledOnce = async () => {
				if (calls++ === 0) throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
				return outputs();
			};
			await assert.rejects(amplifyDestroyPreflight(base({ readOutputs: throttledOnce, sleep: async () => {} })), /still has its stack/);
			assert.strictEqual(calls, 2);
			let tries = 0;
			assert.deepStrictEqual(await retryOnThrottle(async () => (tries++ ? 'ok' : Promise.reject(Object.assign(new Error('x'), { name: 'ThrottlingException' }))), async () => {}), 'ok');
			await assert.rejects(retryOnThrottle(() => Promise.reject(Object.assign(new Error('no'), { name: 'AccessDenied' })), async () => {}), /no/);
		});

		test('a destroy that fails after removing the variables names the keys it removed and says npm run deploy restores them', () => {
			assert.strictEqual(variablesRemovedNote([]), undefined);
			assert.strictEqual(variablesRemovedNote([{ site: site({ environment: 'preview' }), keys: [] }]), undefined);
			assert.match(
				variablesRemovedNote([{ site: site({ environment: 'preview' }), keys: ['BLOCKS_API_URL'] }]) ?? '',
				/BLOCKS_API_URL on preview of my-site.*npm run deploy to keep the stack and restore them/,
			);
		});

		test("a stack in another account than the credentials, which may own an app, is refused: its stacks can't be listed", async () => {
			await assert.rejects(amplifyDestroyPreflight(base({ inAccount: false })), /isn't in the account these credentials are for/);
		});

		test('no Amplify site, an existing app, a kept app, no stack, or another environment: not refused', async () => {
			const none = base({ assemblySites: [], readOutputs: async () => ({ ApiUrl: 'x' }) });
			assert.deepStrictEqual(await amplifyDestroyPreflight(none), []);
			// Code without AmplifyHosting and outputs that can't be read: a plain app goes ahead without a check.
			assert.deepStrictEqual(await amplifyDestroyPreflight({ ...none, readOutputs: denied, listEnvStacks: async () => { throw new Error('not listed'); } }), []);
			for (const o of [{ existingApp: true, manageVariables: false }, { kept: true }]) {
				await amplifyDestroyPreflight(base({ assemblySites: [meta(o)], readOutputs: async () => outputs(o) }));
			}
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ exists: async () => false })), []);
			await amplifyDestroyPreflight(base({ primary: false, assemblySites: [meta({ environment: 'preview' })], readOutputs: async () => ({ ApiUrl: 'x' }) }));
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
					primary: false,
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
				base({ stack: 'app-1a2b-env-preview', primary: false, assemblySites: [meta({ environment: 'preview' })], readOutputs: denied, apis: () => api as never }),
			);
			assert.deepStrictEqual(left.map((x) => x.environment), ['preview']);
			assert.ok(!('BLOCKS_PLATFORM_ENV' in vars), Object.keys(vars).join(', '));
			assert.match(warnings.join('\n'), /aws amplifygen3 var unset BLOCKS_API_URL --app my-site --env preview --region us-east-2/);
			assert.match(warnings.join('\n'), new RegExp(`var unset ${record} `));
		});
	});

	describe('renaming the app', () => {
		const meta = (app: string, o: Partial<AmplifySiteMetadata> = {}): AmplifySiteMetadata => ({
			account: '111122223333', region: 'us-east-2', app, environment: 'production', contextKey: 'k', mustExist: false, existingApp: false, ...o,
		});
		test("a new appName on the stack that owns the app is refused before cdk deploy, since the old app's environments would go", async () => {
			assert.match(appRenameRefusal([site({ app: 'old' })], [meta('new')]) ?? '', /owns the Amplify app old, and appName is now new.*Nothing was deployed/);
			assert.strictEqual(appRenameRefusal([site({ app: 'same' })], [meta('same')]), undefined);
			assert.strictEqual(appRenameRefusal([site({ app: 'old', existingApp: true })], [meta('new', { existingApp: true })]), undefined);
			assert.strictEqual(appRenameRefusal([site({ app: 'old', kept: true })], [meta('new')]), undefined);
			assert.strictEqual(appRenameRefusal([], [meta('new')]), undefined);
			// Through the lookup the deploy runs after synth.
			const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-rename-'));
			try {
				fs.writeFileSync(
					join(dir, 'manifest.json'),
					JSON.stringify({ artifacts: { S: { type: 'aws:cloudformation:stack', metadata: { '/S/Hosting': [{ type: 'cdk-blocks:amplify-site', data: meta('new') }] } } } }),
				);
				await assert.rejects(lookUpBeforeDeploy(dir, dir, noLookups, '111122223333', [site({ app: 'old' })]), /appName is now new/);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
		const noLookups = () => {
			throw new Error('no lookup expected');
		};

		test('removing AmplifyHosting, or switching production to existingApp or another environment, is refused before cdk deploy', async () => {
			const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-removed-'));
			const assembly = (sites: AmplifySiteMetadata[]) =>
				fs.writeFileSync(
					join(dir, 'manifest.json'),
					JSON.stringify({ artifacts: { S: { type: 'aws:cloudformation:stack', metadata: { '/S/Hosting': sites.map((data) => ({ type: 'cdk-blocks:amplify-site', data })) } } } }),
				);
			try {
				const deployed = [site({ app: 'my-site' })];
				assembly([]);
				await assert.rejects(lookUpBeforeDeploy(dir, dir, noLookups, '111122223333', deployed), /no longer declares it \(no AmplifyHosting/);
				assembly([meta('my-site', { existingApp: true })]);
				await assert.rejects(lookUpBeforeDeploy(dir, dir, noLookups, '111122223333', deployed), /existingApp, or another environment.*Nothing was deployed/);
				assembly([meta('my-site', { environment: 'staging' })]);
				await assert.rejects(lookUpBeforeDeploy(dir, dir, noLookups, '111122223333', deployed), /no longer declares it as the stack's own production app/);
				// Nothing deployed, or a kept app: nothing to protect.
				assembly([]);
				assert.strictEqual(await lookUpBeforeDeploy(dir, dir, noLookups, '111122223333', []), false);
				assert.strictEqual(await lookUpBeforeDeploy(dir, dir, noLookups, '111122223333', [site({ kept: true })]), false);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		test("removing AmplifyHosting while the deployed stack can't be read: the deploy stops, from the signals that survive the removal", async () => {
			const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-mayown-'));
			try {
				const denied = () => Promise.reject(Object.assign(new Error('not authorized'), { name: 'AccessDenied' }));
				const read = (mayOwn: boolean) => readDeployedSites({ stack: 'app-1a2b-prod', readOutputs: denied, mayOwnApp: () => mayOwn, sleep: async () => {} });
				await assert.rejects(read(true), /Nothing was deployed: check the credentials/);
				assert.deepStrictEqual(await read(false), []);
				// Not deployed yet: no read error to fail on.
				const missing = () => Promise.reject(Object.assign(new Error('Stack with id app-1a2b-prod does not exist'), { name: 'ValidationError' }));
				assert.deepStrictEqual(await readDeployedSites({ stack: 'app-1a2b-prod', readOutputs: missing, mayOwnApp: () => true }), []);
				assert.deepStrictEqual(await readDeployedSites({ stack: undefined, readOutputs: denied, mayOwnApp: () => true }), []);
				// The signals: nothing for a plain app; then each one on its own.
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir, cdkSource: 'new Hosting(stack, "H", {});' }), false);
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir, cdkSource: "new AmplifyHosting(stack, 'H', {});" }), true);
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir, assemblySites: [meta('my-site')] }), true);
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir, assemblySites: [meta('my-site', { existingApp: true })] }), false);
				fs.mkdirSync(join(dir, '.cdk-blocks-sandbox'));
				fs.writeFileSync(join(dir, '.cdk-blocks-sandbox', 'outputs.production.json'), JSON.stringify({ 'app-prod': outputs() }));
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir }), true);
				fs.writeFileSync(join(dir, '.cdk-blocks-sandbox', 'outputs.production.json'), JSON.stringify({ 'app-prod': outputs({ existingApp: true }) }));
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir }), false);
				fs.writeFileSync(join(dir, 'cdk.context.json'), JSON.stringify({ 'cdk-blocks:amplify:111122223333:us-east-2:my-site:production': { url: 'u' } }));
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir }), true);
				fs.writeFileSync(join(dir, 'cdk.context.json'), JSON.stringify({ 'cdk-blocks:amplify:111122223333:us-east-2:my-site:preview': { url: 'u' } }));
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir }), false);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		test('a fresh checkout with no local record: the deployed template decides, and if it cannot be read either the deploy goes ahead', async () => {
			const denied = () => Promise.reject(Object.assign(new Error('not authorized'), { name: 'AccessDenied' }));
			const read = (templateOwnsApp: () => Promise<boolean | undefined>) =>
				readDeployedSites({ stack: 'app-1a2b-prod', readOutputs: denied, mayOwnApp: () => false, templateOwnsApp, sleep: async () => {} });
			await assert.rejects(read(async () => true), /Nothing was deployed/);
			assert.deepStrictEqual(await read(async () => false), []);
			assert.deepStrictEqual(await read(async () => undefined), []);
			// The template readers: the first that works decides; a denied one passes to the next; all denied is undetermined.
			const amplify = JSON.stringify({ Resources: { App: { Type: 'AWS::AmplifyGen3::App' } } });
			const plain = JSON.stringify({ Resources: { Bucket: { Type: 'AWS::S3::Bucket' } } });
			assert.strictEqual(await deployedTemplateOwnsApp([denied, async () => amplify]), true);
			assert.strictEqual(await deployedTemplateOwnsApp([async () => plain, async () => amplify]), false);
			assert.strictEqual(await deployedTemplateOwnsApp([denied, denied]), undefined);
			// YAML-free JSON with spacing CloudFormation may return.
			assert.strictEqual(await deployedTemplateOwnsApp([async () => '{"Resources":{"A":{"Type" : "AWS::AmplifyGen3::App"}}}']), true);
		});

		test('an unparseable outputs record or cdk.context.json counts as may-own; AmplifyHosting only in a comment does not', () => {
			const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-unparse-'));
			try {
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir, cdkSource: "// was: new AmplifyHosting(stack, 'H', {})\n/* AmplifyHosting */ new Hosting(stack, 'H', {});" }), false);
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir, cdkSource: "const s = 'AmplifyHosting';" }), true);
				fs.writeFileSync(join(dir, 'cdk.context.json'), '{ not json');
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir }), true);
				fs.rmSync(join(dir, 'cdk.context.json'));
				fs.mkdirSync(join(dir, '.cdk-blocks-sandbox'));
				fs.writeFileSync(join(dir, '.cdk-blocks-sandbox', 'outputs.production.json'), '{ truncated');
				assert.strictEqual(mayOwnAmplifyApp({ projectRoot: dir }), true);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		test('moving the stack-owned app to another Region is refused, and the message names the move', () => {
			assert.match(appRenameRefusal([site({ app: 'my-site' })], [meta('my-site', { region: 'us-west-2' })]) ?? '', /now puts it in us-west-2 instead of us-east-2/);
		});

		test('an unreadable deployed stack stops the deploy; one that does not exist yet does not', () => {
			assert.strictEqual(stackMissing(Object.assign(new Error('Stack with id app-prod does not exist'), { name: 'ValidationError' })), true);
			assert.strictEqual(stackMissing(Object.assign(new Error('not authorized'), { name: 'AccessDenied' })), false);
			assert.match(unreadableDeployedStack('app-prod', new Error('not authorized')), /Nothing was deployed: check the credentials \(cloudformation:DescribeStacks\)/);
		});
	});
});
