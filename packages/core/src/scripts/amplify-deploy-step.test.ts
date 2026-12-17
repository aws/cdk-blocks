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
	otherStackAccount,
	templateReaders,
	contextProductionApps,
	deployedTemplateApps,
} from './amplify-deploy-step.js';
import type { SiteDeployResult } from './amplify-site.js';
import { collectSource } from './amplify-source.js';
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

	test("a failed site build still cleans up the targets the stack dropped: its outputs already name only the new one", async () => {
		const { s } = steps();
		s.siteStep = async () => {
			throw new Error("B's build failed");
		};
		const dropped: string[] = [];
		s.previousSites = [site({ app: 'app-a', existingApp: true, manageVariables: true })];
		s.removeDropped = async (previous) => {
			dropped.push(...previous.map((p) => p.app));
		};
		await assert.rejects(deployWithSites(s), /B's build failed/);
		assert.deepStrictEqual(dropped, ['app-a']);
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

	test("preview's role is recorded by the site step too, for a pipeline that never runs the lookup", async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-role-'));
		try {
			const lines: string[] = [];
			const deploy = async (): Promise<SiteDeployResult> => ({ url: 'https://preview.my-site.amplify.app', domains: [], deploymentId: 'd1', warnings: [], roleArn: 'arn:aws:iam::111122223333:role/preview' });
			const run = (o: Partial<AmplifySiteSpec>) =>
				runSiteStep({ projectRoot: dir, stack: 'app-env-preview', outputs: outputs({ url: 'https://preview.my-site.amplify.app', contextKey: 'key', ...o }), apis: () => ({ destroy() {} }) as never, account: '111122223333', log: (l) => lines.push(l), deploy: deploy as never });
			assert.strictEqual((await run({ environment: 'preview' })).contextChanged, false);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')), { key: { roleArn: 'arn:aws:iam::111122223333:role/preview' } });
			assert.ok(lines.some((l) => /Recorded the environment's role/.test(l)), lines.join('\n'));
			// Production's own role is the stack's: nothing to record.
			fs.rmSync(join(dir, 'cdk.context.json'));
			await run({});
			assert.strictEqual(fs.existsSync(join(dir, 'cdk.context.json')), false);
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

		const amplifyLists = (environments: string[] | undefined, calls: string[] = []) =>
			((region: string) => ({
				destroy() {},
				listEnvironments: async (app: string) => {
					calls.push(`${region} ${app}`);
					return environments;
				},
			})) as never;

		test("the app's environments come from Amplify: one another project deployed, or the CLI made, refuses; a sandbox named env- does not", async () => {
			const calls: string[] = [];
			// Another project's stack (any name) and a CLI-made one: ListStacks can't see them by prefix.
			const m = await amplifyDestroyPreflight(base({ apis: amplifyLists(['production', 'preview', 'staging', 'qa1'], calls), listEnvStacks: async () => [] })).then(
				() => '',
				(e: Error) => e.message,
			);
			assert.deepStrictEqual(calls, ['us-east-2 my-site']);
			assert.match(m, /the app still has these environments: staging \(my-site\), qa1 \(my-site\)\.\nNothing was deleted/);
			assert.match(m, /BLOCKS_AMPLIFY_ENV=staging npm run destroy/);
			assert.match(m, /aws amplifygen3 env delete --env qa1 --app my-site --region us-east-2/);
			// A sandbox of a git user named "env" (<stackId>-env-<6 hex>) doesn't block production.
			assert.deepStrictEqual(
				await amplifyDestroyPreflight(base({ apis: amplifyLists(['production', 'preview']), listEnvStacks: async () => ['app-1a2b-env-a1b2c3'] })),
				[site()],
			);
			// Preview's own stack still does, found by its exact name.
			await assert.rejects(amplifyDestroyPreflight(base({ apis: amplifyLists(['production', 'preview']) })), /preview still has its stack: app-1a2b-env-preview/);
			// Amplify answered: a denied ListStacks doesn't refuse.
			const listDenied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:ListStacks'), { name: 'AccessDenied' }));
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ apis: amplifyLists(['production', 'preview']), listEnvStacks: listDenied })), [site()]);
			// The app is already gone: nothing to protect.
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ apis: amplifyLists(undefined), listEnvStacks: async () => [] })), [site()]);
		});

		test("with the code gone and the outputs unreadable, the app's name comes from cdk.context.json or the template, so Amplify is still asked", async () => {
			const calls: string[] = [];
			const gone = base({ assemblySites: [], readOutputs: denied, mayOwnApp: () => true, listEnvStacks: async () => [], apis: amplifyLists(['production', 'preview', 'staging'], calls) });
			await assert.rejects(
				amplifyDestroyPreflight({ ...gone, knownApps: async () => [{ app: 'my-site', region: 'us-east-2' }] }),
				/the app still has this environment: staging \(my-site\)/,
			);
			assert.deepStrictEqual(calls, ['us-east-2 my-site']);
			const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-known-'));
			try {
				fs.writeFileSync(
					join(dir, 'cdk.context.json'),
					JSON.stringify({ 'cdk-blocks:amplify:111122223333:us-east-2:my-site:production': {}, 'cdk-blocks:amplify:999999999999:us-east-2:other:production': {}, 'cdk-blocks:amplify:111122223333:us-east-2:my-site:staging': {} }),
				);
				assert.deepStrictEqual(contextProductionApps(dir, '111122223333'), [{ app: 'my-site', region: 'us-east-2' }]);
				fs.writeFileSync(join(dir, 'cdk.context.json'), '{ not json');
				assert.deepStrictEqual(contextProductionApps(dir), []);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
			const template = JSON.stringify({ Resources: { A: { Type: 'AWS::AmplifyGen3::App', Properties: { AppName: 'my-site' } }, B: { Type: 'AWS::S3::Bucket' } } });
			assert.deepStrictEqual(await deployedTemplateApps([() => Promise.reject(new Error('denied')), async () => template]), ['my-site']);
			assert.strictEqual(await deployedTemplateApps([() => Promise.reject(new Error('denied'))]), undefined);
		});

		test("when Amplify answers but ListStacks is denied, the destroy warns that preview's stack wasn't checked", async () => {
			const warnings: string[] = [];
			const listDenied = () => Promise.reject(Object.assign(new Error('not authorized to perform: cloudformation:ListStacks'), { name: 'AccessDenied' }));
			await amplifyDestroyPreflight(base({ apis: amplifyLists(['production', 'preview']), listEnvStacks: listDenied, warn: (l) => warnings.push(l) }));
			assert.ok(warnings.some((w) => /preview's stack app-1a2b-env-preview still exists.*BLOCKS_AMPLIFY_ENV=preview npm run destroy/s.test(w)), warnings.join('\n'));
		});

		test("when Amplify can't be asked, the stacks are listed instead, without sandbox stacks; a plain app asks neither", async () => {
			const failing = (() => ({ destroy() {}, listEnvironments: async () => Promise.reject(new Error('AccessDenied')) })) as never;
			await assert.rejects(amplifyDestroyPreflight(base({ apis: failing })), /BLOCKS_AMPLIFY_ENV=preview npm run destroy/);
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ apis: failing, listEnvStacks: async () => ['app-1a2b-env-a1b2c3'] })), [site()]);
			const calls: string[] = [];
			assert.deepStrictEqual(await amplifyDestroyPreflight(base({ assemblySites: [], readOutputs: async () => ({ ApiUrl: 'x' }), apis: amplifyLists(['production', 'staging'], calls) })), []);
			assert.deepStrictEqual(calls, []);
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

		test('a stack pinned to another account is read there, through its deploy role only, not as missing in the credentials\' account', () => {
			assert.strictEqual(otherStackAccount({ account: '222233334444' }, '111122223333'), '222233334444');
			assert.strictEqual(otherStackAccount({ account: '222233334444' }, undefined), '222233334444');
			assert.strictEqual(otherStackAccount({ account: '111122223333' }, '111122223333'), undefined);
			assert.strictEqual(otherStackAccount({}, '111122223333'), undefined);
			const o = { stack: 'app-prod', region: 'us-east-2', credentials: {}, account: '222233334444' };
			assert.strictEqual(templateReaders(o).length, 2);
			assert.strictEqual(templateReaders({ ...o, deployRoleOnly: true }).length, 1);
		});

		test('an unreadable deployed stack stops the deploy; one that does not exist yet does not', () => {
			assert.strictEqual(stackMissing(Object.assign(new Error('Stack with id app-prod does not exist'), { name: 'ValidationError' })), true);
			assert.strictEqual(stackMissing(Object.assign(new Error('not authorized'), { name: 'AccessDenied' })), false);
			assert.match(unreadableDeployedStack('app-prod', new Error('not authorized')), /Nothing was deployed: check the credentials \(cloudformation:DescribeStacks\)/);
		});
	});
});
