// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Tests for the publish gate (release-gate.mjs): the Release job publishes only
// when the Release Checks run on the merged Version Packages PR's head passed.
// A missing, failed, cancelled or still-running run blocks the publish, and so
// does a merged tree that differs from the tested head. A push that is not a
// Version Packages merge passes only when nothing is waiting to be published.
//
// Everything runs offline: the GitHub API is a fake that serves fixtures.
// Run: node --test scripts/ci/release-gate.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
	checksVerdict,
	findVersionPr,
	githubApi,
	npmPublished,
	pendingVersions,
	publicPackages,
	resolveTarget,
	runGate,
} from './release-gate.mjs';

const REPO = 'example/repo';
const MERGE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const WORKFLOW = '.github/workflows/release-checks.yml';

const versionPr = (over = {}) => ({
	number: 7,
	merged_at: '2026-12-01T10:00:00Z',
	merge_commit_sha: MERGE,
	base: { ref: 'main' },
	head: { ref: 'changeset-release/main', sha: HEAD, repo: { full_name: REPO } },
	...over,
});

let nextRunId = 100;
/** A Release Checks run plus the jobs it has, as the API returns them. */
const run = ({ sha = HEAD, status = 'completed', conclusion = 'success', jobConclusion = conclusion, jobs, ...over } = {}) => ({
	run: {
		id: nextRunId++,
		event: 'workflow_run',
		path: WORKFLOW,
		head_branch: 'main',
		head_repository: { full_name: REPO },
		status,
		conclusion: status === 'completed' ? conclusion : null,
		html_url: `https://github.com/${REPO}/actions/runs/x`,
		created_at: '2026-12-01T09:30:00Z',
		...over,
	},
	jobs: jobs ?? [
		{ name: 'Find the Version Packages head', status: 'completed', conclusion: 'success' },
		{
			name: `Release Checks (${sha})`,
			status,
			conclusion: status === 'completed' ? jobConclusion : null,
		},
	],
});

/** A fake GitHub API: GET paths to JSON. Unknown paths throw, like a 404. */
function fakeApi({
	pulls = [versionPr()],
	runs = [],
	headTree = TREE,
	mergeTree = TREE,
	noWorkflow = false,
	mergeMessage = 'chore: version packages (#7)',
	versionPulls = [],
} = {}) {
	const calls = [];
	// The jobs of a run come from the run list the last runs call returned.
	let listed = [];
	const api = async (path) => {
		calls.push(path);
		if (path === `/repos/${REPO}/commits/${MERGE}/pulls`) return typeof pulls === 'function' ? pulls() : pulls;
		if (path === `/repos/${REPO}/commits/${MERGE}`) return { commit: { tree: { sha: mergeTree }, message: mergeMessage } };
		if (path.startsWith(`/repos/${REPO}/pulls?`)) return versionPulls;
		if (path === `/repos/${REPO}/commits/${HEAD}`) {
			return { commit: { tree: { sha: headTree }, committer: { date: '2026-12-01T09:00:00Z' } } };
		}
		if (path.startsWith(`/repos/${REPO}/actions/workflows/release-checks.yml/runs?`)) {
			if (noWorkflow) throw Object.assign(new Error('HTTP 404'), { status: 404 });
			listed = typeof runs === 'function' ? runs() : runs;
			return { total_count: listed.length, workflow_runs: listed.map((r) => r.run) };
		}
		const jobsMatch = path.match(/^\/repos\/example\/repo\/actions\/runs\/(\d+)\/jobs\?/);
		if (jobsMatch) {
			const found = listed.find((r) => String(r.run.id) === jobsMatch[1]);
			if (found) return { total_count: found.jobs.length, jobs: found.jobs };
		}
		throw new Error(`unexpected API path ${path}`);
	};
	return { api, calls };
}

/** Runs the gate with a fake clock: sleeping advances it instead of waiting. */
async function gate({ api, pending = async () => [], newer = () => [], timeoutMs = 60_000, missingGraceMs = 10_000, dryRun = false }) {
	let now = 0;
	const lines = [];
	const result = await runGate({
		repo: REPO,
		mergeSha: MERGE,
		api,
		pendingVersions: pending,
		newerVersionMerges: newer,
		dryRun,
		timeoutMs,
		missingGraceMs,
		pollMs: 5_000,
		now: () => now,
		sleep: async (ms) => {
			now += ms;
		},
		log: (line) => lines.push(line),
	});
	return { ...result, lines, waitedMs: now };
}

describe('runGate on a Version Packages merge', () => {
	it('passes when the Release Checks run on the merged head succeeded', async () => {
		const { api } = fakeApi({ runs: [run()] });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
		assert.match(result.message, new RegExp(HEAD));
	});

	it('blocks when no Release Checks run tested the merged head', async () => {
		const { api } = fakeApi({ runs: [] });
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /no Release Checks run/i);
		assert.match(result.message, new RegExp(HEAD));
	});

	it('blocks when the Release Checks workflow does not exist on main', async () => {
		const { api } = fakeApi({ noWorkflow: true });
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /no Release Checks run/i);
	});

	it('stops the publish when a lookup fails', async () => {
		const api = async () => {
			throw Object.assign(new Error('HTTP 403'), { status: 403 });
		};
		await assert.rejects(gate({ api }), /HTTP 403/);
	});

	it('blocks when the only run tested another head', async () => {
		const { api } = fakeApi({ runs: [run({ sha: OTHER })] });
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /no Release Checks run/i);
	});

	it('blocks when the Release Checks run on the merged head failed', async () => {
		const { api } = fakeApi({ runs: [run({ conclusion: 'failure' })] });
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /failure/);
	});

	it('blocks when the run was cancelled', async () => {
		const { api } = fakeApi({ runs: [run({ conclusion: 'cancelled' })] });
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /cancelled/);
	});

	it('blocks when the checks job passed but another job of the run failed', async () => {
		const { api } = fakeApi({ runs: [run({ conclusion: 'failure', jobConclusion: 'success' })] });
		const result = await gate({ api });
		assert.equal(result.ok, false);
	});

	it('passes when the Release Checks run on the merge commit succeeded', async () => {
		const { api } = fakeApi({ runs: [run({ sha: HEAD, conclusion: 'failure' }), run({ sha: MERGE })] });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
	});

	it('passes when a re-run passed after an earlier run failed', async () => {
		const { api } = fakeApi({ runs: [run({ conclusion: 'failure' }), run()] });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
	});

	it('ignores runs that are not workflow_run runs of release-checks.yml from this repository', async () => {
		const { api } = fakeApi({
			runs: [
				run({ event: 'pull_request' }),
				run({ path: '.github/workflows/other.yml' }),
				run({ head_repository: { full_name: 'fork/repo' } }),
				run({ head_branch: 'feature' }),
			],
		});
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /no Release Checks run/i);
	});

	it('waits for a run still in progress and passes once it succeeds', async () => {
		let polls = 0;
		const { api } = fakeApi({
			runs: () => (polls++ < 3 ? [run({ status: 'in_progress' })] : [run()]),
		});
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
		assert.ok(result.waitedMs > 0);
	});

	it('waits for a run whose checks job has no tested head yet', async () => {
		let polls = 0;
		const resolving = () =>
			run({
				status: 'in_progress',
				jobs: [{ name: 'Find the Version Packages head', status: 'in_progress', conclusion: null }],
			});
		const { api } = fakeApi({ runs: () => (polls++ < 2 ? [resolving()] : [run()]) });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
	});

	it('blocks when the run is still in progress at the timeout', async () => {
		const { api } = fakeApi({ runs: [run({ status: 'in_progress' })] });
		const result = await gate({ api, timeoutMs: 30_000 });
		assert.equal(result.ok, false);
		assert.match(result.message, /still running/i);
		assert.ok(result.waitedMs >= 30_000);
	});

	it('waits out the grace period for a run that has not started yet', async () => {
		let polls = 0;
		const { api } = fakeApi({ runs: () => (polls++ < 1 ? [] : [run()]) });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
	});

	it('blocks at once when the merged tree differs from the tested head', async () => {
		const { api } = fakeApi({ runs: [run()], mergeTree: 'e'.repeat(40) });
		const result = await gate({ api });
		assert.equal(result.ok, false);
		assert.match(result.message, /tree differs/i);
		assert.equal(result.waitedMs, 0);
	});

	it('blocks when a newer Version Packages merge is on main', async () => {
		const { api } = fakeApi({ runs: [run()] });
		const result = await gate({ api, newer: () => [OTHER] });
		assert.equal(result.ok, false);
		assert.match(result.message, /newer Version Packages merge/);
	});

	it('pages through the runs and finds a pass past the first page', async () => {
		const others = Array.from({ length: 100 }, () => run({ sha: OTHER }));
		const pass = run();
		const { api, calls } = fakeApi({ runs: [...others, pass] });
		const paged = async (path) => {
			const result = await api(path);
			if (path.includes('/workflows/release-checks.yml/runs?')) {
				const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
				return { workflow_runs: result.workflow_runs.slice((page - 1) * 100, page * 100) };
			}
			return result;
		};
		const result = await gate({ api: paged });
		assert.equal(result.ok, true, result.message);
		assert.equal(calls.filter((c) => c.includes('/workflows/release-checks.yml/runs?')).length, 2);
	});

	it('reads the jobs of a finished run once across polls', async () => {
		let polls = 0;
		const done = run({ sha: OTHER });
		const { api, calls } = fakeApi({ runs: () => (polls++ < 3 ? [done, run({ status: 'in_progress' })] : [done, run()]) });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
		assert.equal(calls.filter((c) => c.includes(`/runs/${done.run.id}/jobs`)).length, 1);
	});

	it('asks again when a Version Packages merge has no linked PR yet', async () => {
		let lookups = 0;
		const { api } = fakeApi({ pulls: () => (lookups++ < 2 ? [] : [versionPr()]), runs: [run()] });
		const result = await gate({ api, pending: async () => ['@scope/pkg@1.2.3'] });
		assert.equal(result.ok, true, result.message);
	});

	it('passes a merged tree that differs from the head once the merge commit itself passed', async () => {
		const { api } = fakeApi({ runs: [run(), run({ sha: MERGE })], mergeTree: 'e'.repeat(40) });
		const result = await gate({ api });
		assert.equal(result.ok, true, result.message);
	});

	it('does not wait in a dry run', async () => {
		const { api } = fakeApi({ runs: [run({ status: 'in_progress' })] });
		const result = await gate({ api, dryRun: true });
		assert.equal(result.ok, false);
		assert.equal(result.waitedMs, 0);
	});
});

describe('runGate on a push that is not a Version Packages merge', () => {
	it('passes when npm already has every package version', async () => {
		const { api } = fakeApi({ pulls: [], mergeMessage: 'fix: something (#9)' });
		const result = await gate({ api, pending: async () => [] });
		assert.equal(result.ok, true, result.message);
		assert.match(result.message, /nothing/i);
	});

	it('blocks when npm does not have a package version yet', async () => {
		const { api } = fakeApi({ pulls: [], mergeMessage: 'fix: something (#9)' });
		const result = await gate({ api, pending: async () => ['@scope/pkg@1.2.3'] });
		assert.equal(result.ok, false);
		assert.match(result.message, /@scope\/pkg@1\.2\.3/);
	});
});

describe('findVersionPr', () => {
	it('finds the merged Version Packages PR of the merge commit', () => {
		assert.equal(findVersionPr([versionPr()], { repo: REPO, mergeSha: MERGE })?.number, 7);
	});

	it('rejects an unmerged PR, another branch, a fork, another base or another merge commit', () => {
		const cases = [
			versionPr({ merged_at: null }),
			versionPr({ head: { ref: 'feature', sha: HEAD, repo: { full_name: REPO } } }),
			versionPr({ head: { ref: 'changeset-release/main', sha: HEAD, repo: { full_name: 'fork/repo' } } }),
			versionPr({ head: { ref: 'changeset-release/main', sha: HEAD, repo: null } }),
			versionPr({ base: { ref: 'other' } }),
			versionPr({ merge_commit_sha: OTHER }),
		];
		for (const pr of cases) assert.equal(findVersionPr([pr], { repo: REPO, mergeSha: MERGE }), null);
	});
});

describe('checksVerdict', () => {
	it('is missing with no runs', () => {
		assert.equal(checksVerdict([], { repo: REPO, shas: [HEAD] }).status, 'missing');
	});

	it('is pending for a queued run with no jobs yet', () => {
		const queued = run({ status: 'queued', jobs: [] });
		assert.equal(checksVerdict([queued], { repo: REPO, shas: [HEAD] }).status, 'pending');
	});

	it('is missing for a finished run that tested another head', () => {
		assert.equal(checksVerdict([run({ sha: OTHER })], { repo: REPO, shas: [HEAD] }).status, 'missing');
	});

	it('is missing for an unfinished run whose checks job tests another head', () => {
		const other = run({ sha: OTHER, status: 'in_progress' });
		assert.equal(checksVerdict([other], { repo: REPO, shas: [HEAD] }).status, 'missing');
	});
});

describe('pendingVersions', () => {
	it('lists the public workspace packages npm does not have', async () => {
		const root = mkdtempSync(join(tmpdir(), 'release-gate-'));
		try {
			const write = (dir, pkg) => {
				mkdirSync(join(root, dir), { recursive: true });
				writeFileSync(join(root, dir, 'package.json'), JSON.stringify(pkg));
			};
			write('.', { name: 'root', workspaces: ['packages/a', 'packages/b', 'packages/c', 'apps/x'] });
			write('packages/a', { name: '@scope/a', version: '1.0.0' });
			write('packages/b', { name: 'b', version: '2.0.0' });
			write('packages/c', { name: '@scope/c', version: '1.1.0' });
			write('apps/x', { name: 'x', version: '0.1.0', private: true });
			const onNpm = new Set(['@scope/a@1.0.0', 'b@1.9.0', '@scope/c@1.1.0']);
			const packages = publicPackages(root);
			assert.equal(packages.length, 3);
			assert.deepEqual(await pendingVersions({ packages, isPublished: async (n, v) => onNpm.has(`${n}@${v}`) }), ['b@2.0.0']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('fails closed on a workspace glob it cannot expand', () => {
		const root = mkdtempSync(join(tmpdir(), 'release-gate-'));
		try {
			writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
			assert.throws(() => publicPackages(root), /glob/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('npmPublished', () => {
	const answer = (statuses) => {
		const urls = [];
		const check = npmPublished({
			registry: 'https://npm.example',
			fetchImpl: async (url) => {
				urls.push(url);
				return { status: statuses.shift() };
			},
			sleep: async () => {},
		});
		return { check, urls };
	};

	it('is true on 200 and false on 404, with the scope slash encoded', async () => {
		const { check, urls } = answer([200, 404]);
		assert.equal(await check('@scope/a', '1.0.0'), true);
		assert.equal(await check('b', '2.0.0'), false);
		assert.deepEqual(urls, ['https://npm.example/@scope%2fa/1.0.0', 'https://npm.example/b/2.0.0']);
	});

	it('retries a server error and throws when it persists', async () => {
		assert.equal(await answer([503, 200]).check('a', '1.0.0'), true);
		await assert.rejects(answer([500, 500, 500, 500]).check('a', '1.0.0'), /HTTP 500/);
	});
});

describe('resolveTarget', () => {
	const openPr = (over = {}) => ({ number: 8, state: 'open', merged_at: null, base: { ref: 'main' }, head: { ref: 'changeset-release/main', sha: HEAD, repo: { full_name: REPO } }, ...over });
	const release = (over = {}) => ({ headSha: MERGE, conclusion: 'success', createdAt: '2026-12-01T10:00:00Z', ...over });

	it('tests the merge commit of a Version Packages merge whose Release run did not succeed', async () => {
		for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
			const { api } = fakeApi({ versionPulls: [openPr()] });
			assert.equal((await resolveTarget({ repo: REPO, api, release: release({ conclusion }) }))?.sha, MERGE, conclusion);
		}
	});

	it('tests nothing after a Version Packages merge that published', async () => {
		const { api } = fakeApi({ versionPulls: [openPr()] });
		assert.equal(await resolveTarget({ repo: REPO, api, release: release() }), null);
	});

	it('tests the head of the open Version Packages PR after any other Release run', async () => {
		const { api } = fakeApi({ pulls: [], versionPulls: [openPr()] });
		assert.equal((await resolveTarget({ repo: REPO, api, release: release({ conclusion: 'failure' }) }))?.sha, HEAD);
	});

	it('tests the head of a PR merged after the Release run started, not of one merged before', async () => {
		const merged = (at) => openPr({ state: 'closed', merged_at: at });
		const late = fakeApi({ pulls: [], versionPulls: [merged('2026-12-01T10:02:00Z')] });
		assert.equal((await resolveTarget({ repo: REPO, api: late.api, release: release() }))?.sha, HEAD);
		const early = fakeApi({ pulls: [], versionPulls: [merged('2026-12-01T09:00:00Z')] });
		assert.equal(await resolveTarget({ repo: REPO, api: early.api, release: release() }), null);
	});

	it('prefers the open PR over a merged one updated later', async () => {
		const old = openPr({ number: 6, state: 'closed', merged_at: '2026-11-01T00:00:00Z', head: { ref: 'changeset-release/main', sha: OTHER, repo: { full_name: REPO } } });
		const { api } = fakeApi({ pulls: [], versionPulls: [old, openPr()] });
		assert.equal((await resolveTarget({ repo: REPO, api, release: release() }))?.sha, HEAD);
	});

	it('ignores a fork PR from a branch of the same name, and tests nothing without a PR', async () => {
		const fork = openPr({ head: { ref: 'changeset-release/main', sha: OTHER, repo: { full_name: 'fork/repo' } } });
		const { api } = fakeApi({ pulls: [], versionPulls: [fork] });
		assert.equal(await resolveTarget({ repo: REPO, api, release: release() }), null);
	});

	it('refuses a Release run head that is not a SHA', async () => {
		const { api } = fakeApi();
		await assert.rejects(resolveTarget({ repo: REPO, api, release: release({ headSha: 'main' }) }), /not a commit SHA/);
	});
});

describe('the Release workflow', () => {
	const ROOT = fileURLToPath(new URL('../../', import.meta.url));
	const workflow = parse(readFileSync(join(ROOT, '.github/workflows/publish-packages.yml'), 'utf8'));
	const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
	const changesets = steps.find((step) => String(step.uses ?? '').startsWith('changesets/action@'));

	it('publishes only through the gated release script', () => {
		assert.ok(changesets, 'no changesets/action step');
		assert.equal(changesets.with['publish-script'], 'npm run release:gated');
		const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
		assert.match(scripts['release:gated'], /^node scripts\/ci\/release-gate\.mjs && npm run release$/);
	});

	it('gives the gate the token it reads the checks with', () => {
		assert.equal(changesets.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
	});

	it('checks out with full history, so the gate sees origin/main', () => {
		const checkout = steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
		assert.equal(checkout.with['fetch-depth'], 0);
	});

	it('is the workflow whose runs start Release Checks', () => {
		const checks = parse(readFileSync(join(ROOT, '.github/workflows/release-checks.yml'), 'utf8'));
		assert.deepEqual(checks.on.workflow_run.workflows, [workflow.name]);
		assert.ok(checks.on.pull_request.paths.includes('.github/workflows/publish-packages.yml'));
		assert.ok(checks.on.pull_request.paths.includes('package.json'));
	});

	it('names the checks job the way the gate looks for it', () => {
		const checks = parse(readFileSync(join(ROOT, '.github/workflows/release-checks.yml'), 'utf8'));
		assert.equal(checks.jobs.checks.name, 'Release Checks (${{ needs.resolve.outputs.sha }})');
	});
});

describe('githubApi', () => {
	const response = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
	const client = (answers) => {
		const seen = [];
		const api = githubApi({
			token: 't',
			baseUrl: 'https://api.example',
			fetchImpl: async (url, init) => {
				seen.push({ url, auth: init.headers.Authorization });
				return answers.shift();
			},
			sleep: async () => {},
		});
		return { api, seen };
	};

	it('sends the token and returns the JSON body', async () => {
		const { api, seen } = client([response(200, { a: 1 })]);
		assert.deepEqual(await api('/x'), { a: 1 });
		assert.deepEqual(seen, [{ url: 'https://api.example/x', auth: 'Bearer t' }]);
	});

	it('retries a 5xx and a rate limit, then succeeds', async () => {
		const { api, seen } = client([response(502, {}), response(403, { message: 'API rate limit exceeded' }), response(200, { ok: true })]);
		assert.deepEqual(await api('/x'), { ok: true });
		assert.equal(seen.length, 3);
	});

	it('fails at once on a permission error', async () => {
		const { api, seen } = client([response(403, { message: 'Resource not accessible by integration' })]);
		await assert.rejects(api('/x'), /HTTP 403/);
		assert.equal(seen.length, 1);
	});

	it('gives up after four transient failures', async () => {
		const { api, seen } = client([response(500, {}), response(500, {}), response(500, {}), response(500, {})]);
		await assert.rejects(api('/x'), /HTTP 500/);
		assert.equal(seen.length, 4);
	});
});
