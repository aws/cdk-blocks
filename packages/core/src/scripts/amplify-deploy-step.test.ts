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
	type DeployWithSitesSteps,
	deployWithSites,
	runSiteStep,
	SiteOriginChangedError,
	type SiteStepResult,
	siteOnlyStep,
} from './amplify-deploy-step.js';
import type { SiteDeployResult } from './amplify-site.js';
import { productionDestroyBlockers, productionDestroyRefusal, siteAfterDestroy } from './destroy.js';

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
});
