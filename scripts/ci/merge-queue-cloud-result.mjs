#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Reports a required AWS E2E check (E2E Sandbox or E2E Production) in the
// merge queue from the result it got on the PR (merge-queue.yml).
//
// The merge queue runs only the local checks on the merge group's commit
// (pr-checks.yml). The AWS E2E jobs ran on the PR, before it could join the
// queue, and don't run a second time. A required check still has to report on
// the merge group, or the queue waits for it until it times out. So this
// passes when the check's latest run on the head commit of every PR in the
// merge group passed, or was skipped because the PR's changes call for no
// E2E job (GitHub counts that skip as passing on the PR too). Anything else,
// including a run that is still going, fails it, and the PR leaves the queue.
//
// The PRs of a merge group: the one in its ref
// (gh-readonly-queue/main/pr-<number>-<sha>) and the ones ahead of it in the
// queue, whose squash commits sit between the group's base and head. A squash
// commit's subject ends in " (#<number>)".
//
// Usage: node scripts/ci/merge-queue-cloud-result.mjs '<check name>'
// in a merge_group run, with GITHUB_TOKEN (checks: read, pull-requests: read,
// contents: read). Uses only Node built-ins, so it needs no npm ci.
//
// Tests: node --test scripts/ci/merge-queue-cloud-result.test.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The GitHub Actions app: the app that reports the required checks. */
export const ACTIONS_APP_ID = 15368;

/** The conclusions that pass. */
const PASSING = new Set(['success', 'skipped']);

/**
 * The PR numbers of a merge group, from its head ref and the subjects of its
 * commits after the base, in ascending order.
 */
export function prNumbers(headRef, subjects) {
	const numbers = new Set();
	const own = /\/pr-(\d+)-[0-9a-f]+$/.exec(headRef ?? '');
	if (own) numbers.add(Number(own[1]));
	for (const subject of subjects) {
		const squash = /\(#(\d+)\)$/.exec(subject.trim());
		if (squash) numbers.add(Number(squash[1]));
	}
	return [...numbers].sort((a, b) => a - b);
}

/**
 * The verdict for one PR from the check runs of one name on its head commit:
 * the latest run counts, so a re-run replaces the run before it.
 */
export function verdict(check, pr, runs) {
	if (runs.length === 0) {
		return { ok: false, message: `#${pr}: no ${check} run on its head commit.` };
	}
	const latest = runs.reduce((a, b) => (Date.parse(b.started_at) > Date.parse(a.started_at) ? b : a));
	if (latest.status !== 'completed') {
		return { ok: false, message: `#${pr}: ${check} is still ${latest.status} (${latest.html_url}).` };
	}
	if (!PASSING.has(latest.conclusion)) {
		return { ok: false, message: `#${pr}: ${check} ended ${latest.conclusion} (${latest.html_url}).` };
	}
	return { ok: true, message: `#${pr}: ${check} ${latest.conclusion} (${latest.html_url}).` };
}

async function api(path) {
	const base = process.env.GITHUB_API_URL ?? 'https://api.github.com';
	const res = await fetch(`${base}${path}`, {
		headers: {
			accept: 'application/vnd.github+json',
			authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
			'x-github-api-version': '2022-11-28',
		},
	});
	if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
	return res.json();
}

async function main(check) {
	if (!check) throw new Error("usage: merge-queue-cloud-result.mjs '<check name>'");
	const repo = process.env.GITHUB_REPOSITORY;
	const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
	const group = event.merge_group;
	if (!group) throw new Error('not a merge_group event');

	const compare = await api(`/repos/${repo}/compare/${group.base_sha}...${group.head_sha}`);
	const subjects = compare.commits.map((c) => c.commit.message.split('\n')[0]);
	const prs = prNumbers(group.head_ref, subjects);
	if (prs.length === 0) {
		console.log(`::error::No PR found in the merge group ${group.head_ref}.`);
		return 1;
	}

	let failed = false;
	for (const pr of prs) {
		const { head } = await api(`/repos/${repo}/pulls/${pr}`);
		const query = new URLSearchParams({ check_name: check, app_id: String(ACTIONS_APP_ID), per_page: '100' });
		const { check_runs } = await api(`/repos/${repo}/commits/${head.sha}/check-runs?${query}`);
		const result = verdict(check, pr, check_runs);
		console.log(result.ok ? result.message : `::error::${result.message}`);
		if (!result.ok) failed = true;
	}
	return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv[2]).then(
		(code) => process.exit(code),
		(e) => {
			console.log(`::error::${e.message}`);
			process.exit(1);
		},
	);
}
