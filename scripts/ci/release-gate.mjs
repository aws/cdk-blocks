// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The publish gate. changesets/action runs it (through `npm run release:gated`
// in publish-packages.yml) right before `changeset publish`, so it runs on
// exactly the pushes that would publish. It exits 0 to let the publish go on and
// 1 to stop it:
//
//   - On the merge of a Version Packages PR, it publishes only when a Release
//     Checks run (release-checks.yml) passed on the PR's head (started by the
//     Release run that last updated the PR) or on the merge commit itself
//     (started when the merge's own Release run failed, see below). A run on
//     the head counts only when the merged tree is the head's tree. A run still in progress is
//     waited for, up to RELEASE_GATE_TIMEOUT_MINUTES (default 45). A missing,
//     failed or cancelled run, or one still running at the timeout, stops the
//     publish.
//   - On any other push (changesets/action also calls the publish script when no
//     changeset is pending), it passes only when every public workspace package
//     version already has its release tag, so there is nothing new to publish.
//     A version without a tag would otherwise reach npm without the checks.
//
// To publish after a stop: the stopped Release run fails, and since the merge
// deleted the version branch, that failure starts Release Checks on the merge
// commit. Once that run passes (re-run its failed jobs if it flaked), re-run
// the failed Release job of the merge commit.
//
// Reading runs, jobs, commits and pull requests of a public repository needs no
// `actions` permission, so the Release job keeps the permissions it has.
//
// Usage: node scripts/ci/release-gate.mjs [--merge-sha <sha>] [--dry-run]
//   --merge-sha  the pushed commit to check (default: $GITHUB_SHA)
//   --dry-run    evaluate once without waiting, print the verdict and exit 0
//                (exit 1 only when the lookup itself fails)
// Env: GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN or GH_TOKEN, GITHUB_API_URL.
// Tested by scripts/ci/release-gate.test.mjs.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const VERSION_BRANCH = 'changeset-release/main';
export const BASE_BRANCH = 'main';
export const CHECKS_WORKFLOW = 'release-checks.yml';
const CHECKS_WORKFLOW_PATH = `.github/workflows/${CHECKS_WORKFLOW}`;
/** The checks job's name; release-checks.yml names it after the head it tested. */
export const checksJobName = (sha) => `Release Checks (${sha})`;
const CHECKS_JOB_PREFIX = 'Release Checks (';

/**
 * The merged Version Packages PR whose squash commit is `mergeSha`, or null.
 * Only a PR from this repository's own version branch into main counts.
 */
export function findVersionPr(pulls, { repo, mergeSha }) {
	return (
		pulls.find(
			(pr) =>
				pr.merged_at &&
				pr.merge_commit_sha === mergeSha &&
				pr.base?.ref === BASE_BRANCH &&
				pr.head?.ref === VERSION_BRANCH &&
				pr.head?.repo?.full_name === repo,
		) ?? null
	);
}

/** True for a run of this repository's release-checks.yml started by workflow_run on main. */
function isGateRun(run, repo) {
	return (
		run.event === 'workflow_run' &&
		String(run.path ?? '').replace(/@.*$/, '') === CHECKS_WORKFLOW_PATH &&
		run.head_branch === BASE_BRANCH &&
		run.head_repository?.full_name === repo
	);
}

/**
 * The verdict from Release Checks runs, each `{ run, jobs }`, on the commits
 * `shas` (all with the same tree):
 *   pass     a finished run passed and its checks job tested one of `shas`
 *   fail     every finished run that tested one did not pass, and none is left
 *   pending  a run that tests (or may yet test) one of them has not finished
 *   missing  no run tested one, and none still could
 */
export function checksVerdict(entries, { repo, shas }) {
	const names = new Set(shas.map(checksJobName));
	const failed = [];
	let pending = null;
	for (const { run, jobs } of entries) {
		if (!isGateRun(run, repo)) continue;
		const checksJob = jobs.find((job) => String(job.name).startsWith(CHECKS_JOB_PREFIX) && !job.name.includes('${{'));
		const done = run.status === 'completed';
		if (checksJob && !names.has(checksJob.name)) continue; // tested another commit
		if (!checksJob) {
			// Still resolving the head (or never ran the checks): only an unfinished
			// run may still turn out to test `sha`.
			if (!done) pending ??= run;
			continue;
		}
		if (!done) {
			pending ??= run;
			continue;
		}
		if (run.conclusion === 'success' && checksJob.conclusion === 'success') return { status: 'pass', run };
		failed.push(run);
	}
	if (pending) return { status: 'pending', run: pending };
	if (failed.length > 0) return { status: 'fail', runs: failed };
	return { status: 'missing' };
}

/**
 * The `name@version` of every public workspace package whose version has no
 * release tag (changeset publish tags each version it publishes).
 */
export function pendingVersions({ root, tags }) {
	const tagSet = new Set(tags);
	const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const pending = [];
	for (const dir of rootPkg.workspaces ?? []) {
		if (/[*?[{]/.test(dir)) throw new Error(`cannot expand the workspace glob "${dir}"; list workspaces explicitly`);
		const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
		if (pkg.private) continue;
		const id = `${pkg.name}@${pkg.version}`;
		if (!tagSet.has(id)) pending.push(id);
	}
	return pending;
}

async function listChecksRuns(api, repo, since) {
	const query = new URLSearchParams({ event: 'workflow_run', per_page: '100', created: `>=${since}` });
	let runs;
	try {
		({ workflow_runs: runs = [] } = await api(`/repos/${repo}/actions/workflows/${CHECKS_WORKFLOW}/runs?${query}`));
	} catch (err) {
		// 404: GitHub has no such workflow on the default branch, so no run exists.
		if (err.status === 404) return [];
		throw err;
	}
	const entries = [];
	for (const run of runs) {
		if (!isGateRun(run, repo)) continue;
		const { jobs = [] } = await api(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
		entries.push({ run, jobs });
	}
	return entries;
}

/**
 * Decides whether the push `mergeSha` may publish. Returns `{ ok, message }`;
 * never throws for a verdict, only for a failed lookup.
 */
export async function runGate({
	repo,
	mergeSha,
	api,
	pendingVersions: pending,
	dryRun = false,
	timeoutMs = 45 * 60_000,
	missingGraceMs = 5 * 60_000,
	pollMs = 30_000,
	now = Date.now,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	log = console.log,
}) {
	const pulls = await api(`/repos/${repo}/commits/${mergeSha}/pulls`);
	const pr = findVersionPr(pulls, { repo, mergeSha });
	if (!pr) {
		const waiting = pending();
		if (waiting.length === 0) {
			return { ok: true, message: `${mergeSha} is not a Version Packages merge and every package version is already tagged: nothing to publish.` };
		}
		return {
			ok: false,
			message:
				`${mergeSha} is not the merge of a Version Packages PR, but these versions have no release tag yet: ${waiting.join(', ')}. ` +
				'Publishing them now would skip the Release Checks. If they come from a Version Packages merge whose publish was stopped, re-run that Release run; otherwise add a changeset so they go through a Version Packages PR.',
		};
	}

	const head = pr.head.sha;
	log(`Version Packages PR #${pr.number} merged as ${mergeSha}; its head was ${head}.`);
	const [merged, tested] = await Promise.all([
		api(`/repos/${repo}/commits/${mergeSha}`),
		api(`/repos/${repo}/commits/${head}`),
	]);
	// The squash commit has the head's tree unless main moved before the merge;
	// then only a run on the merge commit itself tested what would be published.
	const sameTree = merged.commit.tree.sha === tested.commit.tree.sha;
	const shas = sameTree ? [head, mergeSha] : [mergeSha];
	const target = sameTree
		? `${head} (the head of Version Packages PR #${pr.number}) or the merge commit ${mergeSha}`
		: `the merge commit ${mergeSha} (main moved before the merge, so its tree differs from the PR head ${head} and a run on the head does not count)`;
	if (!sameTree) log(`The merged tree differs from the PR head's; only a Release Checks run on ${mergeSha} counts.`);

	const since = tested.commit.committer.date;
	const start = now();
	for (;;) {
		const verdict = checksVerdict(await listChecksRuns(api, repo, since), { repo, shas });
		const waited = now() - start;
		if (verdict.status === 'pass') {
			return { ok: true, message: `Release Checks passed on ${target}: ${verdict.run.html_url}` };
		}
		if (verdict.status === 'fail') {
			const runs = verdict.runs.map((run) => `${run.html_url} (${run.conclusion})`).join(', ');
			return {
				ok: false,
				message: `The Release Checks on ${target} did not pass: ${runs}. If it flaked, re-run its failed jobs and then this Release job; otherwise fix the cause in a PR with a changeset, which opens a new Version Packages PR.`,
			};
		}
		const limit = verdict.status === 'pending' ? timeoutMs : missingGraceMs;
		if (dryRun || waited >= limit) {
			if (verdict.status === 'pending') {
				return {
					ok: false,
					message: `The Release Checks on ${target} are still running (${verdict.run.html_url}). Re-run this Release job once they pass.`,
				};
			}
			return {
				ok: false,
				message: `No Release Checks run tested ${target}. When this Release run ends, Release Checks start on the merge commit on their own; once they pass, re-run this Release job.`,
			};
		}
		log(`Release Checks on ${shas.join(' or ')}: ${verdict.status}; checking again in ${Math.round(pollMs / 1000)}s.`);
		await sleep(pollMs);
	}
}

/** A GitHub REST GET with the job token; retries a 5xx or a rate limit a few times. */
export function githubApi({ token, baseUrl = 'https://api.github.com', fetchImpl = fetch, sleep } = {}) {
	const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	return async (path) => {
		for (let attempt = 1; ; attempt++) {
			const res = await fetchImpl(`${baseUrl}${path}`, {
				headers: {
					Accept: 'application/vnd.github+json',
					'X-GitHub-Api-Version': '2022-11-28',
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
			});
			if (res.ok) return res.json();
			const body = (await res.text()).slice(0, 300);
			// A rate limit answers 429, or 403 with "rate limit" in the message.
			const transient = res.status >= 500 || res.status === 429 || (res.status === 403 && /rate limit/i.test(body));
			if (!transient || attempt >= 4) {
				throw Object.assign(new Error(`GET ${path} failed: HTTP ${res.status} ${body}`), { status: res.status });
			}
			await wait(2 ** attempt * 1000 + Math.floor(Math.random() * 1000));
		}
	};
}

async function main() {
	const { values } = parseArgs({
		options: { 'merge-sha': { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
	});
	const repo = process.env.GITHUB_REPOSITORY;
	const mergeSha = values['merge-sha'] ?? process.env.GITHUB_SHA;
	if (!repo || !/^[0-9a-f]{40}$/.test(mergeSha ?? '')) {
		console.error('::error::release-gate: GITHUB_REPOSITORY and a 40-character --merge-sha or GITHUB_SHA are required.');
		return 1;
	}
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const timeoutMinutes = Number(process.env.RELEASE_GATE_TIMEOUT_MINUTES || 45);
	const api = githubApi({
		token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
		baseUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
	});
	const result = await runGate({
		repo,
		mergeSha,
		api,
		dryRun: values['dry-run'],
		timeoutMs: timeoutMinutes * 60_000,
		pendingVersions: () =>
			pendingVersions({
				root,
				tags: execFileSync('git', ['tag', '--list'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean),
			}),
	});
	if (values['dry-run']) {
		console.log(`release-gate dry run: ${result.ok ? 'would publish' : 'would stop the publish'}. ${result.message}`);
		return 0;
	}
	if (result.ok) {
		console.log(`::notice::release-gate: ${result.message}`);
		return 0;
	}
	console.log(`::error::release-gate: publish stopped. ${result.message}`);
	return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	main().then(
		(code) => process.exit(code),
		(err) => {
			console.log(`::error::release-gate: the lookup failed, so the publish is stopped. ${err.message}`);
			process.exit(1);
		},
	);
}
