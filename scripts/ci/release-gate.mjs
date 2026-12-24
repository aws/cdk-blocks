// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The publish gate, and the commit picker of release-checks.yml.
//
// Gate: changesets/action runs it (through `npm run release:gated` in
// publish-packages.yml) right before `changeset publish`, so it runs on exactly
// the pushes that would publish. It exits 0 to let the publish go on and 1 to
// stop it:
//
//   - On the merge of a Version Packages PR, it publishes only when a Release
//     Checks run (release-checks.yml) passed on the PR's head or on the merge
//     commit itself. A run on the head counts only when the merged tree is the
//     head's tree. A run still in progress is waited for, up to
//     RELEASE_GATE_TIMEOUT_MINUTES (default 70, above the checks' own job
//     timeouts). A missing, failed or cancelled run, or one still running at the
//     timeout, stops the publish, and so does a newer Version Packages merge on
//     main (publishing an older release would move `latest` backwards).
//   - On any other push (changesets/action also calls the publish script when no
//     changeset is pending), it passes only when every public workspace package
//     version is already on npm, which is what `changeset publish` acts on. A
//     version not on npm would otherwise reach it without the checks.
//
// To publish after a stop: the stopped Release run fails, and that failure
// starts Release Checks on the merge commit (see resolveTarget). Once that run
// passes (re-run its failed jobs if it flaked), re-run the failed Release job
// of the merge commit.
//
// Picker (--resolve): the commit a Release Checks run started by a Release run
// tests. See resolveTarget below.
//
// Reading runs, jobs, commits and pull requests of a public repository needs no
// `actions` permission, so the Release job keeps the permissions it has. The
// dry run reads each endpoint once, so release-checks.yml proves that with a
// contents: read token on the PR that changes this file.
//
// Usage:
//   node scripts/ci/release-gate.mjs [--merge-sha <sha>] [--dry-run]
//     --merge-sha  the pushed commit to check (default: $GITHUB_SHA)
//     --dry-run    evaluate once without waiting, read every endpoint the gate
//                  and the picker use, print the verdict and exit 0 (exit 1
//                  only when a lookup fails)
//   node scripts/ci/release-gate.mjs --resolve
//     reads RELEASE_SHA, RELEASE_CONCLUSION and RELEASE_CREATED_AT (the
//     Release run's) and writes `sha=<commit>` to $GITHUB_OUTPUT, or nothing
// Env: GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN or GH_TOKEN, GITHUB_API_URL.
// Tested by scripts/ci/release-gate.test.mjs.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const VERSION_BRANCH = 'changeset-release/main';
export const BASE_BRANCH = 'main';
export const VERSION_COMMIT_SUBJECT = 'chore: version packages';
export const CHECKS_WORKFLOW = 'release-checks.yml';
const CHECKS_WORKFLOW_PATH = `.github/workflows/${CHECKS_WORKFLOW}`;
/** The checks job's name; release-checks.yml names it after the commit it tested. */
export const checksJobName = (sha) => `Release Checks (${sha})`;
const CHECKS_JOB_PREFIX = 'Release Checks (';
const SHA = /^[0-9a-f]{40}$/;
const MAX_RUN_PAGES = 10;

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
			// Still picking its commit (or never ran the checks): only an unfinished
			// run may still turn out to test one of `shas`.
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

/** `{ name, version }` of every public workspace package. */
export function publicPackages(root) {
	const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const packages = [];
	for (const dir of rootPkg.workspaces ?? []) {
		if (/[*?[{]/.test(dir)) throw new Error(`cannot expand the workspace glob "${dir}"; list workspaces explicitly`);
		const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
		if (!pkg.private) packages.push({ name: pkg.name, version: pkg.version });
	}
	return packages;
}

/** The `name@version` of each of `packages` that `isPublished` says npm does not have. */
export async function pendingVersions({ packages, isPublished }) {
	const published = await Promise.all(packages.map(({ name, version }) => isPublished(name, version)));
	return packages.filter((_, i) => !published[i]).map(({ name, version }) => `${name}@${version}`);
}

/**
 * Whether npm has `name@version`: 200 yes, 404 no, anything else throws (after
 * retries) so the gate fails closed.
 */
export function npmPublished({ fetchImpl = fetch, registry = 'https://registry.npmjs.org', sleep } = {}) {
	const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	return async (name, version) => {
		// Encode the whole name (a scoped name's slash becomes %2F), keeping the
		// leading @ the registry expects.
		const url = `${registry}/${encodeURIComponent(name).replace(/^%40/, '@')}/${encodeURIComponent(version)}`;
		for (let attempt = 1; ; attempt++) {
			const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
			if (res.status === 200) return true;
			if (res.status === 404) return false;
			if (attempt >= 4) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
			await wait(2 ** attempt * 1000 + Math.floor(Math.random() * 1000));
		}
	};
}

/**
 * Release Checks runs created since `since`, each with its jobs. The jobs of a
 * finished run never change, so `cache` keeps them across polls.
 */
async function listChecksRuns(api, repo, since, cache) {
	const runs = [];
	for (let page = 1; page <= MAX_RUN_PAGES; page++) {
		const query = new URLSearchParams({ event: 'workflow_run', per_page: '100', page: String(page), created: `>=${since}` });
		let batch;
		try {
			({ workflow_runs: batch = [] } = await api(`/repos/${repo}/actions/workflows/${CHECKS_WORKFLOW}/runs?${query}`));
		} catch (err) {
			// 404: GitHub has no such workflow on the default branch, so no run exists.
			if (err.status === 404) return [];
			throw err;
		}
		runs.push(...batch);
		if (batch.length < 100) break;
	}
	const entries = [];
	for (const run of runs) {
		if (!isGateRun(run, repo)) continue;
		const key = `${run.id}/${run.run_attempt ?? 1}`;
		let jobs = cache.get(key);
		if (!jobs) {
			({ jobs = [] } = await api(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`));
			if (run.status === 'completed') cache.set(key, jobs);
		}
		entries.push({ run, jobs });
	}
	return entries;
}

/**
 * Decides whether the push `mergeSha` may publish. Returns `{ ok, message }`;
 * never throws for a verdict, only for a failed lookup.
 *
 * @param pendingVersions    () => Promise<string[]>: versions npm lacks
 * @param newerVersionMerges (sha) => string[]: Version Packages merges on main after `sha`
 */
export async function runGate({
	repo,
	mergeSha,
	api,
	pendingVersions: pending,
	newerVersionMerges = () => [],
	dryRun = false,
	timeoutMs = 70 * 60_000,
	missingGraceMs = 5 * 60_000,
	pollMs = 30_000,
	now = Date.now,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	log = console.log,
}) {
	const merged = await api(`/repos/${repo}/commits/${mergeSha}`);
	let pr = findVersionPr(await api(`/repos/${repo}/commits/${mergeSha}/pulls`), { repo, mergeSha });
	// GitHub can link a fresh squash commit to its PR a little late.
	const looksLikeVersionMerge = String(merged.commit?.message ?? '').startsWith(VERSION_COMMIT_SUBJECT);
	for (let attempt = 0; !pr && looksLikeVersionMerge && !dryRun && attempt < 3; attempt++) {
		log(`${mergeSha} reads like a Version Packages merge but has no linked PR yet; asking again in ${Math.round(pollMs / 1000)}s.`);
		await sleep(pollMs);
		pr = findVersionPr(await api(`/repos/${repo}/commits/${mergeSha}/pulls`), { repo, mergeSha });
	}

	if (!pr) {
		const waiting = await pending();
		if (waiting.length === 0) {
			return { ok: true, message: `${mergeSha} is not a Version Packages merge and npm already has every package version: nothing to publish.` };
		}
		return {
			ok: false,
			message:
				`${mergeSha} is not the merge of a Version Packages PR, but npm does not have ${waiting.join(', ')} yet. ` +
				"Publishing them now would skip the Release Checks. If they come from a Version Packages merge whose publish was stopped, re-run that merge's Release job once its Release Checks pass; otherwise add a changeset so they go through a Version Packages PR.",
		};
	}

	const head = pr.head.sha;
	log(`Version Packages PR #${pr.number} merged as ${mergeSha}; its head was ${head}.`);
	const newer = newerVersionMerges(mergeSha);
	if (newer.length > 0) {
		return {
			ok: false,
			message: `A newer Version Packages merge is on main (${newer.join(', ')}); publishing ${mergeSha} now would move npm's latest back to an older release.`,
		};
	}

	const tested = await api(`/repos/${repo}/commits/${head}`);
	// The squash commit has the head's tree unless main moved before the merge;
	// then only a run on the merge commit itself tested what would be published,
	// and that run can only start once this Release run has ended: no waiting.
	const sameTree = merged.commit.tree.sha === tested.commit.tree.sha;
	const shas = sameTree ? [head, mergeSha] : [mergeSha];
	const target = sameTree
		? `${head} (the head of Version Packages PR #${pr.number}) or the merge commit ${mergeSha}`
		: `the merge commit ${mergeSha} (main moved before the merge, so its tree differs from the PR head ${head} and a run on the head does not count)`;
	if (!sameTree) log(`The merged tree differs from the PR head's; only a Release Checks run on ${mergeSha} counts.`);

	const since = tested.commit.committer.date;
	const cache = new Map();
	const start = now();
	for (;;) {
		const verdict = checksVerdict(await listChecksRuns(api, repo, since, cache), { repo, shas });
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
		if (dryRun || !sameTree || waited >= limit) {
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

/**
 * The commit a Release Checks run started by the Release run `release`
 * (`{ headSha, conclusion, createdAt }`) tests, as `{ sha, reason }`, or null:
 *
 *   1. The Release run was a Version Packages merge that did not end in success
 *      (the gate stopped it, or it was cancelled or timed out): the merge commit,
 *      so a re-run of the stopped publish finds a run on it. A merge that
 *      succeeded has published; nothing to test.
 *   2. Otherwise, the newest Version Packages PR: its head while it is open, and
 *      also when it was merged after this Release run was created (merged before
 *      its head was tested). An older merged PR needs nothing.
 */
export async function resolveTarget({ repo, api, release }) {
	const { headSha, conclusion, createdAt } = release;
	if (!SHA.test(headSha ?? '')) throw new Error(`not a commit SHA: "${headSha}"`);
	const stopped = findVersionPr(await api(`/repos/${repo}/commits/${headSha}/pulls`), { repo, mergeSha: headSha });
	if (stopped) {
		if (conclusion === 'success') return null;
		return { sha: headSha, reason: `the Release run of Version Packages merge ${headSha} ended "${conclusion}"; testing the merge commit` };
	}
	const owner = repo.split('/')[0];
	const query = new URLSearchParams({ head: `${owner}:${VERSION_BRANCH}`, base: BASE_BRANCH, state: 'all', sort: 'updated', direction: 'desc', per_page: '10' });
	const pulls = (await api(`/repos/${repo}/pulls?${query}`)).filter(
		(p) => p.head?.ref === VERSION_BRANCH && p.head?.repo?.full_name === repo && p.base?.ref === BASE_BRANCH,
	);
	// The open PR first: an old merged one can be "updated" later (a lock, a
	// comment) and sort above it. Otherwise the most recently merged one.
	const pr =
		pulls.find((p) => p.state === 'open') ??
		pulls.filter((p) => p.merged_at).sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))[0];
	if (!pr) return null;
	if (pr.state === 'open') return { sha: pr.head.sha, reason: `the head of open Version Packages PR #${pr.number}` };
	if (pr.merged_at && Date.parse(pr.merged_at) >= Date.parse(createdAt)) {
		return { sha: pr.head.sha, reason: `the head of Version Packages PR #${pr.number}, merged after this Release run started` };
	}
	return null;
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

/** Reads, once each, the endpoints the gate and the picker use that the verdict did not. */
async function probe(api, repo, isPublished, packages) {
	const { workflow_runs: runs = [] } = await api(`/repos/${repo}/actions/workflows/publish-packages.yml/runs?per_page=1`);
	const jobs = runs[0] ? ((await api(`/repos/${repo}/actions/runs/${runs[0].id}/jobs?filter=latest&per_page=100`)).jobs ?? []) : [];
	const owner = repo.split('/')[0];
	const pulls = await api(`/repos/${repo}/pulls?${new URLSearchParams({ head: `${owner}:${VERSION_BRANCH}`, state: 'all', per_page: '1' })}`);
	const first = packages[0];
	const onNpm = first ? await isPublished(first.name, first.version) : null;
	console.log(
		`Probe: read ${runs.length} Release run and its ${jobs.length} jobs, ${pulls.length} Version Packages PR, ` +
			`and npm${first ? ` (${first.name}@${first.version} published: ${onNpm})` : ''}.`,
	);
}

async function main() {
	const { values } = parseArgs({
		options: {
			'merge-sha': { type: 'string' },
			'dry-run': { type: 'boolean', default: false },
			resolve: { type: 'boolean', default: false },
		},
	});
	const repo = process.env.GITHUB_REPOSITORY;
	if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
		console.log('::error::release-gate: GITHUB_REPOSITORY is required.');
		return 1;
	}
	const api = githubApi({
		token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
		baseUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
	});

	if (values.resolve) {
		const target = await resolveTarget({
			repo,
			api,
			release: {
				headSha: process.env.RELEASE_SHA,
				conclusion: process.env.RELEASE_CONCLUSION,
				createdAt: process.env.RELEASE_CREATED_AT,
			},
		});
		if (!target) {
			console.log('No Version Packages commit to test.');
			return 0;
		}
		if (!SHA.test(target.sha)) throw new Error(`not a commit SHA: "${target.sha}"`);
		console.log(`Testing ${target.sha}: ${target.reason}.`);
		if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sha=${target.sha}\n`);
		return 0;
	}

	const mergeSha = values['merge-sha'] ?? process.env.GITHUB_SHA;
	if (!SHA.test(mergeSha ?? '')) {
		console.log('::error::release-gate: a 40-character --merge-sha or GITHUB_SHA is required.');
		return 1;
	}
	const timeoutMinutes = Number(process.env.RELEASE_GATE_TIMEOUT_MINUTES || 70);
	if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
		console.log('::error::release-gate: RELEASE_GATE_TIMEOUT_MINUTES must be a positive number.');
		return 1;
	}
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const isPublished = npmPublished();
	const packages = publicPackages(root);
	const result = await runGate({
		repo,
		mergeSha,
		api,
		dryRun: values['dry-run'],
		timeoutMs: timeoutMinutes * 60_000,
		pendingVersions: () => pendingVersions({ packages, isPublished }),
		// Needs origin/main: the Release job checks out with fetch-depth: 0.
		newerVersionMerges: (sha) =>
			execFileSync('git', ['log', '--format=%H', `--grep=^${VERSION_COMMIT_SUBJECT}`, `${sha}..origin/${BASE_BRANCH}`], {
				cwd: root,
				encoding: 'utf8',
			})
				.split('\n')
				.filter(Boolean),
	});
	if (values['dry-run']) {
		console.log(`release-gate dry run: ${result.ok ? 'would publish' : 'would stop the publish'}. ${result.message}`);
		await probe(api, repo, isPublished, packages);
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
			console.log(`::error::release-gate: a lookup failed, so nothing is published. ${err.message}`);
			process.exit(1);
		},
	);
}
