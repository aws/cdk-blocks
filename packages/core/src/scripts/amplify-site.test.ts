// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { type AmplifySiteSpec, SITE_OUTPUT_ID } from '../amplify/site-spec.js';
import {
	type Alias,
	type Deployment,
	deploySite,
	ExternalDeploymentError,
	lookUpSites,
	deployKey,
	marker,
	ownedVariable,
	plan,
	removeSiteContext,
	removeSiteVariables,
	SiteBuildError,
	type SiteApi,
	SiteSupersededError,
	sitesFromOutputs,
	sitesInAssembly,
	writeSiteContext,
} from './amplify-site.js';
import { collectSource, zip } from './amplify-source.js';

let project: string;
before(() => {
	project = fs.mkdtempSync(join(os.tmpdir(), 'amplify-site-'));
	fs.writeFileSync(join(project, 'package.json'), '{"name":"site"}');
	fs.writeFileSync(join(project, 'package-lock.json'), '{}');
	fs.writeFileSync(join(project, 'page.js'), 'export default 1;');
});
after(() => fs.rmSync(project, { recursive: true, force: true }));

const STACK = 'app-prod';
const spec = (o: Partial<AmplifySiteSpec> = {}): AmplifySiteSpec => ({
	v: 1,
	region: 'us-east-2',
	app: 'my-site',
	environment: 'production',
	root: '.',
	exclude: [],
	onExternalDeployment: 'fail',
	allowGitDeploys: false,
	existingApp: false,
	manageVariables: false,
	variables: { BLOCKS_API_URL: 'https://api.example.com/' },
	contextKey: 'k',
	url: '',
	...o,
});

/**
 * A fake Amplify environment. A created deployment builds for `buildPolls`
 * polls, then succeeds (or fails) and is routed to, as AUTO_ROUTE_TO_LATEST does.
 */
class FakeAmplify implements SiteApi {
	deployments: Deployment[] = [];
	private routes: string[] = [];
	/** When the alias's routing last changed. */
	aliasUpdatedAt?: Date;
	/** Amplify routes the environment to a deployment that succeeds (AUTO_ROUTE_TO_LATEST). */
	autoRoute = true;
	domains: { domain: string; aliasArn?: string; status: string }[] = [];
	vars: Record<string, string> = {};
	tags = new Map<string, Record<string, string>>();
	calls: string[] = [];
	failCreate = false;
	get live(): string[] {
		return this.routes;
	}
	set live(ids: string[]) {
		this.routes = ids;
		this.aliasUpdatedAt = new Date(++this.n * 1000);
	}
	buildPolls = 1;
	failBuild = false;
	environmentExists = true;
	gitTriggers: string[] = [];
	buildLog?: (app: string, id: string) => Promise<string[]>;
	/** Run once on each getDeployment of a building deployment: simulates a change made in Amplify meanwhile. */
	onPoll?: (f: FakeAmplify) => void;
	private n = 0;
	private polls = new Map<string, number>();

	add(d: Partial<Deployment> & { DeploymentId: string }, live = false): Deployment {
		const full: Deployment = { Status: 'SUCCEEDED', CreatedAt: new Date(++this.n * 1000), DeploymentArn: `arn:d/${d.DeploymentId}`, ...d };
		this.deployments.push(full);
		if (live) this.live = [full.DeploymentId];
		return full;
	}
	async getEnvironment() {
		return this.environmentExists ? { gitTriggers: this.gitTriggers, roleArn: 'arn:aws:iam::1:role/r' } : undefined;
	}
	async listDeployments(_a?: string, _e?: string, newerThan?: Date) {
		return this.deployments.filter((d) => !newerThan || (d.CreatedAt?.getTime() ?? 0) > newerThan.getTime()).map((d) => ({ ...d }));
	}
	async getDeployment(_a: string, _e: string, id: string) {
		const d = this.deployments.find((x) => x.DeploymentId === id);
		if (!d) throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
		if (d.Status === 'BUILDING') {
			this.onPoll?.(this);
			const p = (this.polls.get(id) ?? 0) + 1;
			this.polls.set(id, p);
			if (p > this.buildPolls) {
				d.Status = this.failBuild ? 'FAILED' : 'SUCCEEDED';
				d.EndedAt = new Date(++this.n * 1000);
				if (this.failBuild) d.StatusReason = '\u001b[31mnpm ERR! build failed\u001b[0m';
				else if (this.autoRoute) this.live = [id];
			}
		}
		return { ...d };
	}
	async listAliases(): Promise<Alias[]> {
		return [
			{
				AliasName: 'production',
				AliasArn: 'arn:alias/production',
				Type: 'ENVIRONMENT',
				Url: 'https://my-site.amplify.app',
				UpdatedAt: this.aliasUpdatedAt,
				RoutingConfig: this.live.map((DeploymentId) => ({ DeploymentId, Weight: 100 })),
			},
		];
	}
	async listDomains() {
		return this.domains;
	}
	async routeAlias(_a: string, _e: string, _al: string, id: string) {
		this.calls.push(`route ${id}`);
		this.live = [id];
	}
	async createSourceUpload() {
		this.calls.push('upload');
		return { SourceUploadId: 'u1', UploadUrl: 'https://upload' };
	}
	async putUpload() {}
	async createDeployment(_a: string, _e: string, _u: string, Description: string, tags: Record<string, string>) {
		this.calls.push('create');
		if (this.failCreate) throw Object.assign(new Error('quota'), { name: 'ServiceQuotaExceededException' });
		const d = this.add({ DeploymentId: `d${this.n + 1}`, Status: 'BUILDING', Description });
		this.tags.set(d.DeploymentArn!, tags);
		return d;
	}
	async deleteDeployment(_a: string, _e: string, id: string) {
		this.calls.push(`delete ${id}`);
		if (this.live.includes(id)) throw Object.assign(new Error('routed'), { name: 'ConflictException' });
		const d = this.deployments.find((x) => x.DeploymentId === id);
		if (d) d.Status = 'CANCELLED';
	}
	async listVariables() {
		return { ...this.vars };
	}
	async putVariables(_a: string, _e: string, v: Record<string, string>) {
		this.calls.push(`put ${Object.keys(v).sort().join(',')}`);
		Object.assign(this.vars, v);
	}
	async deleteVariables(_a: string, _e: string, keys: string[]) {
		this.calls.push(`delvars ${keys.join(',')}`);
		const deleted = keys.filter((k) => k in this.vars);
		for (const k of deleted) delete this.vars[k];
		return deleted;
	}
}

const run = (f: FakeAmplify, s = spec(), stack = STACK) =>
	deploySite(s, { stack, projectRoot: project, api: f, log: () => {}, sleep: async () => {}, pollMs: 0 });
/** The variables a stack-managed environment has, without the stack's record of them. */
const userVars = (f: FakeAmplify) => Object.fromEntries(Object.entries(f.vars).filter(([k]) => !k.startsWith('CDK_BLOCKS_OWNED_')));

/** The key the step computes for the project's current source. */
async function currentMarker(f: FakeAmplify, s = spec()): Promise<string> {
	await run(f, s);
	return f.deployments.at(-1)!.Description!;
}

describe('Amplify site deploy', () => {
	test('a new environment: uploads, builds, waits until live, returns the URL', async () => {
		const f = new FakeAmplify();
		const r = await run(f);
		assert.strictEqual(r.url, 'https://my-site.amplify.app');
		assert.deepStrictEqual(f.calls, ['upload', 'create']);
		assert.ok(f.deployments[0].Description!.startsWith(`cdk-blocks:${STACK}:`));
		assert.deepStrictEqual(f.live, [r.deploymentId]);
	});

	test('the same source again is already live: nothing is uploaded', async () => {
		const f = new FakeAmplify();
		await run(f);
		f.calls = [];
		await run(f);
		assert.deepStrictEqual(f.calls, []);
	});

	test("a deployment made outside the stack is refused under 'fail', before anything changes", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		await assert.rejects(run(f), (e: Error) => e instanceof ExternalDeploymentError && /not made by this stack/.test(e.message));
		assert.deepStrictEqual(f.calls, []);
	});

	test("under 'deploy' it is replaced with a warning", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		const r = await run(f, spec({ onExternalDeployment: 'deploy' }));
		assert.ok(r.warnings.some((w) => /replaced/.test(w)));
	});

	test('a rollback in Amplify to an earlier deployment of this stack is refused', async () => {
		const f = new FakeAmplify();
		const old = f.add({ DeploymentId: 'old', Description: marker(STACK, 'aaaa') });
		f.add({ DeploymentId: 'new', Description: marker(STACK, 'bbbb') });
		f.live = [old.DeploymentId];
		await assert.rejects(run(f), /rolled back in Amplify/);
	});

	test('a re-created stack, or a retry after a failed build, finds its own last deployment', async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.add({ DeploymentId: 'broken', Description: marker(STACK, 'bbbb'), Status: 'FAILED' });
		const r = await run(f);
		assert.notStrictEqual(r.deploymentId, 'mine');
	});

	test("another stack's deployment is never taken over, even for an existing app", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'other', Description: marker('other-prod', 'aaaa') }, true);
		await assert.rejects(run(f, spec({ existingApp: true })), ExternalDeploymentError);
	});

	test("an existing app's first deploy takes over the site that is live", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		const r = await run(f, spec({ existingApp: true }));
		assert.deepStrictEqual(f.live, [r.deploymentId]);
		// After that, a CLI deploy is refused again.
		f.add({ DeploymentId: 'cli2', Description: 'from the CLI' }, true);
		await assert.rejects(run(f, spec({ existingApp: true })), ExternalDeploymentError);
	});

	test("a failed build throws a clear error, and the previous site stays live; a rerun builds again", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.failBuild = true;
		await assert.rejects(run(f), (e: Error) => e instanceof SiteBuildError && /npm ERR! build failed/.test(e.message) && /previous deployment/.test(e.message) && !e.message.includes('\u001b'));
		assert.deepStrictEqual(f.live, ['mine']);
		f.failBuild = false;
		f.calls = [];
		await run(f);
		assert.deepStrictEqual(f.calls, ['upload', 'create']);
	});

	test("the environment is passed on as soon as Amplify returns it, before a build that then fails (780)", async () => {
		const f = new FakeAmplify();
		f.failBuild = true;
		const seen: string[] = [];
		await assert.rejects(
			deploySite(spec(), { stack: STACK, projectRoot: project, api: f, log: () => {}, sleep: async () => {}, pollMs: 0, onEnvironment: (e) => seen.push(e.roleArn ?? '') }),
			SiteBuildError,
		);
		assert.deepStrictEqual(seen, ['arn:aws:iam::1:role/r']);
	});

	test("a failed build prints the end of the build log when it can be read", async () => {
		const f = new FakeAmplify();
		f.failBuild = true;
		f.buildLog = async () => ['Running TypeScript ...', "app/page.tsx(70,14): error TS2322: Type 'string' is not assignable to type 'number'."];
		await assert.rejects(run(f), /error TS2322/);
	});

	test("a rollback made in Amplify while ours builds keeps theirs and cancels ours under 'fail'", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' });
		f.buildPolls = 3;
		f.onPoll = (x) => {
			x.live = ['cli'];
			x.onPoll = undefined;
		};
		await assert.rejects(run(f), /went live outside the stack while/);
		assert.deepStrictEqual(f.live, ['cli']);
		assert.strictEqual(f.deployments.at(-1)!.Status, 'CANCELLED');
	});

	test('a change made just as ours finished (Amplify promoted ours) routes back to theirs, then removes ours', async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' });
		f.buildPolls = 0;
		const real = f.listAliases.bind(f);
		let first = true;
		f.listAliases = async () => {
			// The first read after ours succeeded: someone promoted cli, then Amplify promoted ours over it.
			const ours = f.deployments.at(-1)!;
			if (first && ours.DeploymentId !== 'cli' && ours.Status === 'SUCCEEDED') {
				first = false;
				return [{ AliasName: 'production', Type: 'ENVIRONMENT', Url: 'https://my-site.amplify.app', RoutingConfig: [{ DeploymentId: 'cli', Weight: 100 }] }];
			}
			return real();
		};
		await assert.rejects(run(f), /went live outside the stack/);
		assert.ok(f.calls.includes('route cli'));
	});

	test("someone else's running deployment is refused under 'fail'; this stack's own for another source is cancelled", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'theirs', Description: 'cli', Status: 'BUILDING' });
		await assert.rejects(run(f), /in progress and was not made by this stack/);
		const g = new FakeAmplify();
		g.add({ DeploymentId: 'stale', Description: marker(STACK, 'zzzz'), Status: 'BUILDING' });
		await run(g);
		assert.ok(g.calls.includes('delete stale'));
	});

	test("this stack's running deployment of the same source is followed, not started again", async () => {
		const f = new FakeAmplify();
		const target = await currentMarker(new FakeAmplify());
		f.add({ DeploymentId: 'running', Description: target, Status: 'BUILDING' });
		const r = await run(f);
		assert.strictEqual(r.deploymentId, 'running');
		assert.ok(!f.calls.includes('create'));
	});

	test('a missing environment says what to do', async () => {
		const f = new FakeAmplify();
		f.environmentExists = false;
		await assert.rejects(run(f, spec({ environment: 'preview' })), /deploy it first/);
		await assert.rejects(run(f, spec({ existingApp: true })), /existingApp is set/);
	});

	test('Git triggers turned on outside the stack warn, with different text for an existing app', async () => {
		const f = new FakeAmplify();
		f.gitTriggers = ['PUSH'];
		const r = await run(f);
		assert.ok(r.warnings.some((w) => /turned on for production outside the stack/.test(w)));
		const g = new FakeAmplify();
		g.gitTriggers = ['PUSH'];
		const e = await run(g, spec({ existingApp: true }));
		assert.ok(e.warnings.some((w) => /doesn't manage this existing app's Git settings/.test(w)));
	});

	test("an existing app's first takeover that failed to build can be retried", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		f.failBuild = true;
		await assert.rejects(run(f, spec({ existingApp: true })), SiteBuildError);
		f.failBuild = false;
		const r = await run(f, spec({ existingApp: true }));
		assert.deepStrictEqual(f.live, [r.deploymentId]);
	});

	test("an existing app's first takeover interrupted mid-build (Ctrl-C) is followed on the rerun, or cancelled for a new source", async () => {
		const target = await currentMarker(new FakeAmplify());
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		f.add({ DeploymentId: 'running', Description: target, Status: 'BUILDING' });
		const r = await run(f, spec({ existingApp: true }));
		assert.strictEqual(r.deploymentId, 'running');
		const g = new FakeAmplify();
		g.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		g.add({ DeploymentId: 'stale', Description: marker(STACK, 'zzzz'), Status: 'BUILDING' });
		const r2 = await run(g, spec({ existingApp: true }));
		assert.ok(g.calls.includes('delete stale'));
		assert.deepStrictEqual(g.live, [r2.deploymentId]);
	});

	test('a build of this stack that succeeded but was never made live (the deploy was stopped first) is made live on the rerun', async () => {
		const target = await currentMarker(new FakeAmplify());
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.add({ DeploymentId: 'unrouted', Description: target, EndedAt: new Date(1e9) });
		const r = await run(f);
		assert.strictEqual(r.deploymentId, 'unrouted');
		assert.ok(f.calls.includes('route unrouted') && !f.calls.includes('create'), f.calls.join('; '));
		// The same for an existing app's takeover.
		const g = new FakeAmplify();
		g.add({ DeploymentId: 'cli', Description: 'from the CLI' }, true);
		g.add({ DeploymentId: 'unrouted', Description: target, EndedAt: new Date(1e9) });
		assert.strictEqual((await run(g, spec({ existingApp: true }))).deploymentId, 'unrouted');
		// One that was live and was rolled back from is still a rollback.
		const h = new FakeAmplify();
		const old = h.add({ DeploymentId: 'old', Description: marker(STACK, 'aaaa') });
		h.add({ DeploymentId: 'new', Description: target, EndedAt: new Date(1000) });
		h.live = [old.DeploymentId];
		await assert.rejects(run(h), /rolled back in Amplify/);
	});

	test('a change made outside the stack after ours succeeded, before it went live, keeps theirs', async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.add({ DeploymentId: 'cli', Description: 'from the CLI' });
		f.buildPolls = 0;
		f.autoRoute = false;
		const real = f.listAliases.bind(f);
		let reads = 0;
		f.listAliases = async () => {
			// The first read after ours succeeded is the build loop's; the second is the wait for it to go live.
			const ours = f.deployments.at(-1)!;
			if (ours.DeploymentId !== 'cli' && ours.Status === 'SUCCEEDED' && ++reads === 2) f.live = ['cli'];
			return real();
		};
		await assert.rejects(run(f), /went live outside the stack/);
		assert.deepStrictEqual(f.live, ['cli']);
		assert.ok(!f.calls.some((c) => c.startsWith('route d')), f.calls.join('; '));
	});

	test("a deployment started outside the stack while ours builds is what goes live under 'fail'", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.buildPolls = 3;
		f.onPoll = (x) => {
			x.add({ DeploymentId: 'cli', Description: 'from the CLI', Status: 'BUILDING' });
			x.onPoll = undefined;
		};
		await assert.rejects(run(f), /started outside the stack while/);
		assert.strictEqual(f.deployments.find((d) => d.Description?.startsWith(`cdk-blocks:${STACK}:`) && d.DeploymentId !== 'mine')!.Status, 'CANCELLED');
	});

	test("under 'deploy', a deployment started outside the stack while ours builds is waited for, and ours is made live again, not reported live while theirs can replace it (641)", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.buildPolls = 3;
		// A Git push lands while ours builds; it finishes after ours, and Amplify routes the environment to it.
		f.onPoll = (x) => {
			x.add({ DeploymentId: 'git', Description: 'Git push', Status: 'BUILDING' });
			x.onPoll = undefined;
		};
		// Routed back right away, not by the late fallback that routes a deployment Amplify never did.
		let reads = 0;
		const list = f.listAliases.bind(f);
		f.listAliases = async () => {
			if (++reads > 100) throw new Error('ours was never routed back');
			return list();
		};
		const r = await deploySite(spec({ onExternalDeployment: 'deploy' }), { stack: STACK, projectRoot: project, api: f, log: () => {}, sleep: async () => {}, pollMs: 0, liveTimeoutMs: 1e12 });
		assert.strictEqual(f.deployments.find((d) => d.DeploymentId === 'git')!.Status, 'SUCCEEDED');
		assert.deepStrictEqual(f.live, [r.deploymentId]);
		assert.ok(r.warnings.some((w) => /git was started outside the stack while .* replaces it/.test(w)), r.warnings.join('\n'));
	});

	test('a deploy started outside the stack while our source uploads is refused before ours is created, and waited for under deploy', async () => {
		// Its creation time is before ours: only the first list says it came after the step looked.
		const outsideDuringUpload = (f: FakeAmplify, status = 'BUILDING') => {
			f.putUpload = async () => {
				f.add({ DeploymentId: 'console', Description: 'from the console', Status: status });
			};
		};
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		outsideDuringUpload(f);
		await assert.rejects(run(f), (e: Error) => e instanceof ExternalDeploymentError && /console was started outside the stack while the site source was uploading/.test(e.message));
		assert.ok(!f.calls.includes('create'), f.calls.join('; '));
		// Under 'deploy': ours waits until it has finished, so it can't go live after ours.
		const g = new FakeAmplify();
		g.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		outsideDuringUpload(g);
		const waited: string[] = [];
		const get = g.getDeployment.bind(g);
		g.getDeployment = async (a, e, id) => {
			if (id === 'console' && !waited.length) waited.push(`waited before ${g.calls.includes('create') ? 'create' : 'nothing'}`);
			return get(a, e, id);
		};
		const r = await run(g, spec({ onExternalDeployment: 'deploy' }));
		assert.deepStrictEqual(waited, ['waited before nothing']);
		assert.deepStrictEqual(g.live, [r.deploymentId]);
		// A failed one changes nothing.
		const h = new FakeAmplify();
		h.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		outsideDuringUpload(h, 'FAILED');
		await run(h);
	});

	test("a deployment made outside the stack that predates ours, but wasn't in the first list, is still seen while ours builds", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.buildPolls = 3;
		f.onPoll = (x) => {
			// Created between the step's first list and our CreateDeployment, listed only now.
			x.deployments.push({ DeploymentId: 'cli', Description: 'from the CLI', Status: 'BUILDING', CreatedAt: new Date(1500) });
			x.onPoll = undefined;
		};
		await assert.rejects(run(f), /cli was started outside the stack while/);
	});

	test('a deploy whose build another deploy of the same stack cancelled says so, not "fix the site"', async () => {
		const f = new FakeAmplify();
		f.buildPolls = 3;
		f.onPoll = (x) => {
			const ours = x.deployments.at(-1)!;
			ours.Status = 'CANCELLED';
			x.onPoll = undefined;
			// The other deploy starts its own deployment only after its upload, a little later.
			const list = x.listDeployments.bind(x);
			let reads = 0;
			x.listDeployments = async () => {
				if (++reads === 2) x.add({ DeploymentId: 'newer', Description: marker(STACK, 'ffff'), Status: 'BUILDING' });
				return list();
			};
		};
		await assert.rejects(run(f), (e: Error) => e instanceof SiteSupersededError && /another npm run deploy of this stack/.test(e.message) && !/Fix the site/.test(e.message));
		// Cancelled outside any deploy: a different message.
		const g = new FakeAmplify();
		g.buildPolls = 3;
		g.onPoll = (x) => {
			x.deployments.at(-1)!.Status = 'CANCELLED';
			x.onPoll = undefined;
		};
		await assert.rejects(run(g), (e: Error) => e instanceof SiteBuildError && /cancelled outside this deploy/.test(e.message));
	});

	test('the result names the active custom domains routed to the environment; a pending one is noted, not trusted', async () => {
		const f = new FakeAmplify();
		f.domains = [
			{ domain: 'WWW.Example.com', aliasArn: 'arn:alias/production', status: 'ACTIVE' },
			{ domain: 'new.example.com', aliasArn: 'arn:alias/production', status: 'PENDING_DNS_VALIDATION' },
		];
		const lines: string[] = [];
		const r = await deploySite(spec(), { stack: STACK, projectRoot: project, api: f, log: (l) => lines.push(l), sleep: async () => {}, pollMs: 0 });
		assert.deepStrictEqual(r.domains, ['https://www.example.com']);
		assert.ok(lines.some((l) => /new.example.com is pending dns validation, not active yet/.test(l)), lines.join('\n'));
	});

	test("a deployment started outside the stack that fails while ours builds doesn't stop ours", async () => {
		const f = new FakeAmplify();
		f.add({ DeploymentId: 'mine', Description: marker(STACK, 'aaaa') }, true);
		f.buildPolls = 3;
		f.onPoll = (x) => {
			x.add({ DeploymentId: 'cli', Description: 'from the CLI', Status: 'FAILED' });
			x.add({ DeploymentId: 'cli2', Description: 'from the CLI', Status: 'EXPIRED' });
			x.onPoll = undefined;
		};
		const r = await run(f);
		assert.deepStrictEqual(f.live, [r.deploymentId]);
		assert.ok(!f.calls.some((c) => c.startsWith('delete d')), f.calls.join('; '));
	});

	test('a cancelled deploy whose deployment Amplify never returned says it was cancelled, not superseded by an older one', async () => {
		const f = new FakeAmplify();
		// An older deployment of this stack, from before ours.
		f.add({ DeploymentId: 'older', Description: marker(STACK, 'eeee'), Status: 'FAILED' });
		const real = f.createDeployment.bind(f);
		f.createDeployment = async (...a: Parameters<FakeAmplify['createDeployment']>) => {
			const d = await real(...a);
			f.deployments = f.deployments.filter((x) => x.DeploymentId !== d.DeploymentId);
			// CreateDeployment returns no creation time.
			return { DeploymentId: d.DeploymentId, Status: d.Status, DeploymentArn: d.DeploymentArn };
		};
		const now = Date.now();
		f.deployments[0].CreatedAt = new Date(now - 10_000);
		await assert.rejects(
			deploySite(spec(), { stack: STACK, projectRoot: project, api: f, log: () => {}, sleep: async () => {}, pollMs: 0, now: () => now }),
			(e: Error) => e instanceof SiteBuildError && /deleted outside this deploy/.test(e.message),
		);
	});

	test('a deploy that supersedes ours is still found when its deployment appears about 2 minutes later (a large upload)', async () => {
		const f = new FakeAmplify();
		f.buildPolls = 3;
		let clock = 1_000_000;
		let cancelledAt: number | undefined;
		f.onPoll = (x) => {
			x.deployments.at(-1)!.Status = 'CANCELLED';
			cancelledAt = clock;
			x.onPoll = undefined;
		};
		const list = f.listDeployments.bind(f);
		let added = false;
		f.listDeployments = async (a?: string, e?: string, newerThan?: Date) => {
			if (!added && cancelledAt !== undefined && clock - cancelledAt >= 120_000) {
				added = true;
				f.add({ DeploymentId: 'newer', Description: marker(STACK, 'ffff'), Status: 'BUILDING', CreatedAt: new Date(clock) });
			}
			return list(a, e, newerThan);
		};
		await assert.rejects(
			deploySite(spec(), {
				stack: STACK,
				projectRoot: project,
				api: f,
				log: () => {},
				sleep: async (ms) => {
					clock += ms;
				},
				now: () => clock,
				pollMs: 0,
			}),
			(e: Error) => e instanceof SiteSupersededError && /deployment newer/.test(e.message),
		);
	});

	test("a deployment of this stack created at the same moment as ours isn't taken for the one that superseded it", async () => {
		const f = new FakeAmplify();
		const now = 5_000_000;
		f.add({ DeploymentId: 'same', Description: marker(STACK, 'eeee'), Status: 'FAILED', CreatedAt: new Date(now) });
		const real = f.createDeployment.bind(f);
		f.createDeployment = async (...a: Parameters<FakeAmplify['createDeployment']>) => {
			const d = await real(...a);
			f.deployments = f.deployments.filter((x) => x.DeploymentId !== d.DeploymentId);
			return { DeploymentId: d.DeploymentId, Status: d.Status, DeploymentArn: d.DeploymentArn };
		};
		// An API that ignores newerThan: the step's own comparison must be strict.
		const list = f.listDeployments.bind(f);
		f.listDeployments = async (a?: string, e?: string) => list(a, e);
		await assert.rejects(
			deploySite(spec(), { stack: STACK, projectRoot: project, api: f, log: () => {}, sleep: async () => {}, pollMs: 0, now: () => now }),
			(e: Error) => e instanceof SiteBuildError && /deleted outside this deploy/.test(e.message),
		);
	});

	test("while ours builds, the deployments are read only back to the newest the step first saw, not the whole history", async () => {
		const f = new FakeAmplify();
		for (let i = 0; i < 5; i++) f.add({ DeploymentId: `old${i}`, Description: marker(STACK, `k${i}`), Status: 'FAILED' });
		f.buildPolls = 3;
		const real = f.listDeployments.bind(f);
		const seen: number[] = [];
		f.listDeployments = async (a?: string, e?: string, newerThan?: Date) => {
			const r = await real(a, e, newerThan);
			seen.push(r.length);
			return r;
		};
		await run(f);
		// The first read is the whole history; every later one old4 (the newest seen, read again at the bound) and ours at most.
		const [first, ...later] = seen;
		assert.strictEqual(first, 5);
		assert.ok(later.length > 0 && later.every((n) => n <= 2), JSON.stringify(seen));
	});

	describe('variables (preview, existing app)', () => {
		const managed = (variables: Record<string, string>, o: Partial<AmplifySiteSpec> = {}) =>
			spec({ environment: 'preview', manageVariables: true, variables, ...o });

		test('puts the declared ones and, in the same call, the record of their keys', async () => {
			const f = new FakeAmplify();
			await run(f, managed({ A: '1', B: '2' }));
			assert.deepStrictEqual(f.vars, { A: '1', B: '2', [ownedVariable(STACK)]: 'A B' });
			assert.ok(f.calls.includes(`put A,B,${ownedVariable(STACK)}`), f.calls.join('; '));
		});

		test('the record survives a deployment that failed to start, so destroy still removes the keys', async () => {
			const f = new FakeAmplify();
			f.failCreate = true;
			await assert.rejects(run(f, managed({ A: '1' })), /quota/);
			assert.deepStrictEqual(userVars(f), { A: '1' });
			await removeSiteVariables(managed({}), STACK, f, () => {});
			assert.deepStrictEqual(f.vars, {});
		});

		test('the already-live path keeps the record, so a revert after a failed build still cleans up', async () => {
			const f = new FakeAmplify();
			await run(f, managed({ A: '1' }));
			f.failBuild = true;
			await assert.rejects(run(f, managed({ A: '1', B: '2' })), SiteBuildError);
			f.failBuild = false;
			// Back to the source that is live: nothing to build, and B (no longer declared) goes.
			await run(f, managed({ A: '1' }));
			assert.deepStrictEqual(userVars(f), { A: '1' });
			await removeSiteVariables(managed({}), STACK, f, () => {});
			assert.deepStrictEqual(f.vars, {});
		});

		test("destroying a former owner keeps the keys the stack that took over also set", async () => {
			const f = new FakeAmplify();
			await run(f, managed({ A: '1', OLD: 'x' }), 'old-stack');
			await run(f, managed({ A: '2' }, { onExternalDeployment: 'deploy' }), 'new-stack');
			await removeSiteVariables(managed({}), 'old-stack', f, () => {});
			assert.deepStrictEqual(userVars(f), { A: '2' });
			assert.ok(!(ownedVariable('old-stack') in f.vars));
		});

		test('a key removed by hand does not stop the others from being removed', async () => {
			const f = new FakeAmplify();
			await run(f, managed({ A: '1', B: '2' }));
			delete f.vars.A;
			const removed = await removeSiteVariables(managed({}), STACK, f, () => {});
			assert.deepStrictEqual(removed, { deleted: ['B'], failed: [] });
			assert.deepStrictEqual(f.vars, {});
		});

		test('a change to the variables alone deploys the site again (the build reads them)', async () => {
			const f = new FakeAmplify();
			await run(f, managed({ BLOCKS_API_URL: 'https://old/' }));
			f.calls = [];
			await run(f, managed({ BLOCKS_API_URL: 'https://new/' }));
			assert.ok(f.calls.includes('create'), f.calls.join('; '));
			assert.notStrictEqual(deployKey('d', { A: '1' }), deployKey('d', { A: '2' }));
			assert.notStrictEqual(deployKey('d', { A: '1' }), deployKey('d', { B: '1' }));
		});

		test('a stale key whose delete fails is still recorded, so the next deploy deletes it', async () => {
			const f = new FakeAmplify();
			await run(f, managed({ A: '1', B: '2' }));
			// The next deploy drops B, and Amplify throttles the delete of B once.
			const del = f.deleteVariables.bind(f);
			let failed = false;
			f.deleteVariables = async (a: string, e: string, keys: string[]) => {
				if (!failed && keys.includes('B')) {
					failed = true;
					throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
				}
				return del(a, e, keys);
			};
			await assert.rejects(run(f, managed({ A: '1' })), /Rate exceeded/);
			assert.ok(f.vars[ownedVariable(STACK)].split(' ').includes('B'), `record: ${f.vars[ownedVariable(STACK)]}`);
			await run(f, managed({ A: '1' }));
			assert.deepStrictEqual(userVars(f), { A: '1' });
			assert.strictEqual(f.vars[ownedVariable(STACK)], 'A');
		});

		test('deletes only keys it set before and no longer declares, never ones set with var set', async () => {
			const f = new FakeAmplify();
			f.vars.HANDSET = 'x';
			await run(f, managed({ A: '1', B: '2' }));
			await run(f, managed({ A: '1' }));
			assert.deepStrictEqual(userVars(f), { HANDSET: 'x', A: '1' });
		});

		test('a refused deploy changes no variable', async () => {
			const f = new FakeAmplify();
			f.add({ DeploymentId: 'cli', Description: 'cli' }, true);
			await assert.rejects(run(f, managed({ A: '1' })));
			assert.deepStrictEqual(f.vars, {});
		});

		test('replacing a variable set outside the stack warns', async () => {
			const f = new FakeAmplify();
			f.vars.A = 'theirs';
			const r = await run(f, managed({ A: 'ours' }));
			assert.ok(r.warnings.some((w) => /set outside the stack/.test(w)));
		});

		test('destroy removes the keys the stack set, and only those', async () => {
			const f = new FakeAmplify();
			f.vars.HANDSET = 'x';
			await run(f, managed({ A: '1', B: '2' }));
			await removeSiteVariables(managed({}), STACK, f, () => {});
			assert.deepStrictEqual(f.vars, { HANDSET: 'x' });
			// The second destroy finds no record, and does nothing.
			assert.deepStrictEqual(await removeSiteVariables(managed({}), STACK, f, () => {}), { deleted: [], failed: [] });
		});
	});

	test('plan: a split rollout that is all ours, including the last one, is not external', () => {
		const mine = (id: string, k: string, t: number): Deployment => ({ DeploymentId: id, Status: 'SUCCEEDED', Description: marker(STACK, k), CreatedAt: new Date(t) });
		const a = mine('a', 'aaaa', 1);
		const b = mine('b', 'bbbb', 2);
		assert.strictEqual(plan({ stack: STACK, key: 'cccc', deployments: [a, b], live: [a, b], existingApp: false }).external, undefined);
		const cli: Deployment = { DeploymentId: 'c', Status: 'SUCCEEDED', Description: 'cli' };
		assert.match(plan({ stack: STACK, key: 'cccc', deployments: [b, cli], live: [b, cli], existingApp: false }).external ?? '', /split/);
	});

	test('sitesFromOutputs matches the output id AmplifyHosting writes', () => {
		assert.strictEqual(SITE_OUTPUT_ID, 'AmplifySite');
	});

	test('sitesFromOutputs reads the AmplifySite outputs only', () => {
		const s = spec();
		assert.deepStrictEqual(sitesFromOutputs({ HostingAmplifySite1A2B3C4D: JSON.stringify(s), ApiUrl: 'x', HostingHostingUrl0A1B2C3D: 'y' }), [s]);
	});

	test("the sites' metadata is read from the manifest and from a stack's own metadata file", () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-asm-'));
		try {
			const site = { region: 'us-east-2', app: 'a', environment: 'production', contextKey: 'k', mustExist: false, existingApp: false };
			fs.writeFileSync(
				join(dir, 'manifest.json'),
				JSON.stringify({
					artifacts: {
						S: { type: 'aws:cloudformation:stack', properties: { stackName: 'app-prod' }, additionalMetadataFile: 'S.metadata.json' },
						T: { type: 'aws:cloudformation:stack', metadata: { '/T/Hosting': [{ type: 'cdk-blocks:amplify-site', data: { ...site, app: 'b' } }] } },
					},
				}),
			);
			fs.writeFileSync(join(dir, 'S.metadata.json'), JSON.stringify({ '/S/Hosting': [{ type: 'aws:cdk:logicalId', data: 'x' }, { type: 'cdk-blocks:amplify-site', data: site }] }));
			assert.deepStrictEqual(sitesInAssembly(dir), [
				{ stack: 'app-prod', site },
				{ stack: 'T', site: { ...site, app: 'b' } },
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the lookup records the URL, the custom domains routed to the environment and the role, keeping other keys', async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-ctx-'));
		try {
			fs.writeFileSync(join(dir, 'cdk.context.json'), JSON.stringify({ other: 1 }));
			const f = new FakeAmplify();
			f.domains = [
				{ domain: 'www.example.com', aliasArn: 'arn:alias/production', status: 'ACTIVE' },
				{ domain: 'pending.example.com', aliasArn: 'arn:alias/production', status: 'PENDING_CERTIFICATE_VALIDATION' },
				{ domain: 'preview.example.com', aliasArn: 'arn:alias/preview', status: 'ACTIVE' },
				{ domain: 'example.com', status: 'ACTIVE' },
			];
			const meta = { account: '111122223333', region: 'us-east-2', app: 'my-site', environment: 'production', contextKey: 'key', mustExist: false, existingApp: false };
			assert.strictEqual(await lookUpSites([meta], dir, () => f), true);
			const ctx = JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8'));
			assert.deepStrictEqual(ctx, {
				other: 1,
				key: { url: 'https://my-site.amplify.app', domains: ['https://www.example.com'], roleArn: 'arn:aws:iam::1:role/r' },
			});
			assert.strictEqual(await lookUpSites([meta], dir, () => f), false);
			// Checked on every deploy: a recorded value Amplify no longer has is replaced.
			f.domains = [];
			assert.strictEqual(await lookUpSites([meta], dir, () => f), true);
			assert.strictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')).key.domains, undefined);
			assert.strictEqual(removeSiteContext(dir, 'key'), true);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')), { other: 1 });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a site synthesized without a known account is not looked up or recorded under an account-less key', async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-noacct-'));
		try {
			const f = new FakeAmplify();
			const meta = { region: 'us-east-2', app: 'my-site', environment: 'production', contextKey: 'cdk-blocks:amplify:unknown-account:us-east-2:my-site:production', mustExist: false, existingApp: false };
			assert.strictEqual(await lookUpSites([meta], dir, () => f), false);
			assert.strictEqual(fs.existsSync(join(dir, 'cdk.context.json')), false);
			// Nothing is looked up for it either.
			await lookUpSites([meta], dir, () => {
				throw new Error('looked up a site with no account');
			});
			// And nothing writes an account-less key, whoever asks.
			assert.strictEqual(writeSiteContext(dir, meta.contextKey, { url: 'https://my-site.amplify.app' }), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a cached URL isn't kept when the environment is gone or has no alias", async () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-gone-'));
		try {
			const cached = { url: 'https://old.amplify.app', domains: ['https://www.example.com'], roleArn: 'arn:aws:iam::1:role/r' };
			fs.writeFileSync(join(dir, 'cdk.context.json'), JSON.stringify({ other: 1, key: cached }));
			const meta = { account: '111122223333', region: 'us-east-2', app: 'my-site', environment: 'staging', contextKey: 'key', mustExist: false, existingApp: false };
			// The stack was deleted elsewhere: the entry goes, so the API falls back to the placeholder origin.
			const gone = new FakeAmplify();
			gone.environmentExists = false;
			assert.strictEqual(await lookUpSites([meta], dir, () => gone), true);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')), { other: 1 });
			// The environment has no alias (no deployment yet): its URL goes too.
			fs.writeFileSync(join(dir, 'cdk.context.json'), JSON.stringify({ other: 1, key: cached }));
			const bare = new FakeAmplify();
			bare.listAliases = async () => [];
			assert.strictEqual(await lookUpSites([meta], dir, () => bare), true);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(join(dir, 'cdk.context.json'), 'utf-8')).key, { roleArn: 'arn:aws:iam::1:role/r' });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the lookup stops the deploy early when an environment that must exist does not', async () => {
		const f = new FakeAmplify();
		f.environmentExists = false;
		const meta = { account: '111122223333', region: 'us-east-2', app: 'my-site', environment: 'preview', contextKey: 'key', mustExist: true, existingApp: false };
		await assert.rejects(lookUpSites([meta], project, () => f), /deploy it first/);
		assert.strictEqual(await lookUpSites([{ ...meta, environment: 'staging', mustExist: false }], project, () => f), false);
	});
});

describe('Amplify site source', () => {
	test('leaves out dependencies, build output and key material, keeps a credentials/ directory of code', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-src-'));
		try {
			const put = (p: string, body = 'x') => {
				fs.mkdirSync(join(dir, p, '..'), { recursive: true });
				fs.writeFileSync(join(dir, p), body);
			};
			for (const p of ['package.json', 'app/page.tsx', 'credentials/index.ts', 'docs/a.md']) put(p);
			for (const p of ['node_modules/x/i.js', '.next/b.js', 'cdk.context.json', '.env.local', 'AuthKey_ABC.p8', 'key.pem', 'credentials', 'sub/id_rsa', 'cert.p12', '.aws/credentials', 'x.tfstate']) {
				put(p.startsWith('credentials') && p === 'credentials' ? 'sub/credentials' : p);
			}
			put('.amplifyignore', '# comment\ndocs\n');
			const names = collectSource(dir, []).map((f) => f.name);
			assert.deepStrictEqual(names, ['.amplifyignore', 'app/page.tsx', 'credentials/index.ts', 'package.json']);
			// A re-include in `exclude` can't bring a secret back.
			assert.ok(!collectSource(dir, ['!*.p8']).some((f) => f.name.endsWith('.p8')));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a symbolic link never uploads an excluded file under another name, nor anything outside the site', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-link-'));
		const outside = fs.mkdtempSync(join(os.tmpdir(), 'amplify-outside-'));
		try {
			fs.writeFileSync(join(dir, 'package.json'), '{}');
			fs.writeFileSync(join(dir, '.env.production'), 'SECRET=1');
			fs.writeFileSync(join(dir, 'AuthKey.p8'), 'key');
			fs.writeFileSync(join(dir, 'real.js'), 'ok');
			fs.writeFileSync(join(outside, 'x.js'), 'outside');
			fs.mkdirSync(join(dir, 'config'));
			fs.symlinkSync('../.env.production', join(dir, 'config', 'app.env'));
			fs.symlinkSync('../AuthKey.p8', join(dir, 'config', 'key.txt'));
			fs.symlinkSync('../real.js', join(dir, 'config', 'alias.js'));
			fs.symlinkSync(join(outside, 'x.js'), join(dir, 'out.js'));
			fs.symlinkSync('.', join(dir, 'self'));
			const warnings: string[] = [];
			const names = collectSource(dir, [], (w) => warnings.push(w)).map((f) => f.name);
			assert.deepStrictEqual(names, ['config/alias.js', 'package.json', 'real.js']);
			assert.ok(warnings.some((w) => /config\/app.env: a symbolic link to .env.production, which is excluded/.test(w)), warnings.join('\n'));
			assert.ok(warnings.some((w) => /out.js: a symbolic link to .*outside the site directory/.test(w)), warnings.join('\n'));
			assert.ok(warnings.some((w) => /self: a symbolic link to a directory that contains it/.test(w)), warnings.join('\n'));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	test('.amplifyignore can exclude a credentials/ directory; the CDK output directory is never uploaded', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-ign-'));
		try {
			fs.writeFileSync(join(dir, 'package.json'), '{}');
			fs.mkdirSync(join(dir, 'credentials'));
			fs.writeFileSync(join(dir, 'credentials', 'index.ts'), 'x');
			fs.mkdirSync(join(dir, 'infra-out'));
			fs.writeFileSync(join(dir, 'infra-out', 'manifest.json'), '{}');
			assert.ok(collectSource(dir, []).some((f) => f.name === 'credentials/index.ts'));
			fs.writeFileSync(join(dir, '.amplifyignore'), 'credentials/\n');
			const names = collectSource(dir, [], () => {}, ['infra-out']).map((f) => f.name);
			assert.deepStrictEqual(names, ['.amplifyignore', 'package.json']);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('an executable file keeps its execute bits in the zip', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-mode-'));
		try {
			fs.writeFileSync(join(dir, 'build.sh'), '#!/bin/sh\n');
			fs.chmodSync(join(dir, 'build.sh'), 0o755);
			fs.writeFileSync(join(dir, 'page.js'), 'x');
			const files = collectSource(dir, []);
			const body = zip(files);
			// The central directory entries, in order: each one's external attributes hold the Unix mode.
			const modes: number[] = [];
			for (let i = body.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); i >= 0; i = body.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), i + 4)) {
				modes.push(body.readUInt32LE(i + 38) >>> 16);
			}
			assert.deepStrictEqual(modes, [0o100755, 0o100644]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a symbolic link to a directory never uploads what its target excludes', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-dirlink-'));
		try {
			fs.writeFileSync(join(dir, 'package.json'), '{}');
			fs.mkdirSync(join(dir, 'private'));
			fs.writeFileSync(join(dir, 'private', 'secret.txt'), 'x');
			fs.mkdirSync(join(dir, 'conf', 'keys'), { recursive: true });
			fs.writeFileSync(join(dir, 'conf', 'keys', 'token.txt'), 'x');
			fs.writeFileSync(join(dir, '.amplifyignore'), 'private/\nconf/keys/\n');
			fs.symlinkSync('private', join(dir, 'pub'));
			fs.symlinkSync('conf', join(dir, 'cfg'));
			const names = collectSource(dir, []).map((f) => f.name);
			assert.deepStrictEqual(names, ['.amplifyignore', 'package.json']);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a ! re-include in .amplifyignore or exclude still works, and still cannot bring back a secret', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-neg-'));
		try {
			fs.writeFileSync(join(dir, 'package.json'), '{}');
			fs.mkdirSync(join(dir, 'docs'));
			for (const f of ['a.md', 'keep.md', 'key.pem']) fs.writeFileSync(join(dir, 'docs', f), 'x');
			fs.mkdirSync(join(dir, 'drafts'));
			for (const f of ['a.md', 'keep.md']) fs.writeFileSync(join(dir, 'drafts', f), 'x');
			fs.writeFileSync(join(dir, '.amplifyignore'), 'docs/*\n!docs/keep.md\n!docs/key.pem\n');
			const names = collectSource(dir, ['drafts/*', '!drafts/keep.md']).map((f) => f.name);
			assert.deepStrictEqual(names, ['.amplifyignore', 'docs/keep.md', 'drafts/keep.md', 'package.json']);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('an anchored exclude also applies through a linked directory', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-anchor-'));
		try {
			fs.writeFileSync(join(dir, 'package.json'), '{}');
			fs.mkdirSync(join(dir, 'config'));
			fs.writeFileSync(join(dir, 'config', 'secrets.json'), 'x');
			fs.writeFileSync(join(dir, 'config', 'app.json'), 'x');
			fs.symlinkSync('config', join(dir, 'cfg'));
			fs.writeFileSync(join(dir, '.amplifyignore'), '/config/secrets.json\n');
			assert.deepStrictEqual(collectSource(dir, []).map((f) => f.name), ['.amplifyignore', 'cfg/app.json', 'config/app.json', 'package.json']);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('re-includes of README.md and package.json work, and .dev.vars.* is never uploaded', () => {
		const dir = fs.mkdtempSync(join(os.tmpdir(), 'amplify-reinc-'));
		try {
			for (const f of ['package.json', 'tsconfig.json', 'README.md', 'NOTES.md', '.dev.vars', '.dev.vars.production']) fs.writeFileSync(join(dir, f), '{}');
			fs.writeFileSync(join(dir, '.amplifyignore'), '*.md\n!README.md\n*.json\n!package.json\n');
			assert.deepStrictEqual(collectSource(dir, []).map((f) => f.name), ['.amplifyignore', 'README.md', 'package.json']);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the zip is deterministic', () => {
		const files = [{ name: 'a.txt', data: Buffer.from('hello hello hello hello') }, { name: 'b/c.txt', data: Buffer.from('x') }];
		assert.ok(zip(files).equals(zip(files)));
		assert.strictEqual(zip(files).readUInt32LE(0), 0x04034b50);
	});
});
