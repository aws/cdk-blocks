// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Tests for scripts/ci/merge-queue-cloud-result.mjs, which reports E2E Sandbox
// and E2E Production in the merge queue from the PR's own results, and for
// merge-queue.yml, which runs it.
//
// Run: node --test scripts/ci/merge-queue-cloud-result.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { prNumbers, verdict } from './merge-queue-cloud-result.mjs';

const WORKFLOWS = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));

const run = (over) => ({
	status: 'completed',
	conclusion: 'success',
	started_at: '2026-12-10T10:00:00Z',
	html_url: 'https://example.com/run',
	...over,
});

describe('prNumbers', () => {
	it('reads the PR from the merge group ref', () => {
		assert.deepEqual(prNumbers('refs/heads/gh-readonly-queue/main/pr-1364-4b1f2d8d0123', []), [1364]);
	});

	it('adds the PRs ahead in the queue from their squash commits', () => {
		const subjects = ['fix(core): one (#1900)', 'ci: two (#1901)', 'feat: three (#1364)'];
		assert.deepEqual(prNumbers('refs/heads/gh-readonly-queue/main/pr-1364-abc123', subjects), [1364, 1900, 1901]);
	});

	it('counts only a number at the end of the subject', () => {
		assert.deepEqual(prNumbers('', ['fix: follow-up to (#900) part two', 'revert (#12) (#34)']), [34]);
	});

	it('finds nothing in an unknown ref without squash commits', () => {
		assert.deepEqual(prNumbers('refs/heads/other', ['no number']), []);
	});
});

describe('verdict', () => {
	it('passes a successful or skipped run', () => {
		assert.equal(verdict('E2E Sandbox', 1, [run()]).ok, true);
		assert.equal(verdict('E2E Sandbox', 1, [run({ conclusion: 'skipped' })]).ok, true);
	});

	it('fails without a run', () => {
		assert.match(verdict('E2E Sandbox', 1, []).message, /no E2E Sandbox run/);
	});

	for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'neutral', 'stale']) {
		it(`fails a run that ended ${conclusion}`, () => {
			assert.equal(verdict('E2E Production', 1, [run({ conclusion })]).ok, false);
		});
	}

	it('fails a run that is still going', () => {
		const r = verdict('E2E Production', 1, [run({ status: 'in_progress', conclusion: null })]);
		assert.equal(r.ok, false);
		assert.match(r.message, /still in_progress/);
	});

	it('takes the latest run, so a re-run replaces a failure', () => {
		const failed = run({ conclusion: 'failure', started_at: '2026-12-10T09:00:00Z' });
		assert.equal(verdict('E2E Sandbox', 1, [failed, run()]).ok, true);
		assert.equal(verdict('E2E Sandbox', 1, [run(), failed]).ok, true);
		const rerunFailed = run({ conclusion: 'failure', started_at: '2026-12-10T11:00:00Z' });
		assert.equal(verdict('E2E Sandbox', 1, [run(), rerunFailed]).ok, false);
	});
});

describe('merge-queue.yml', () => {
	const workflow = parse(readFileSync(`${WORKFLOWS}merge-queue.yml`, 'utf8'));
	const prE2e = parse(readFileSync(`${WORKFLOWS}pr-e2e.yml`, 'utf8'));
	const ruleset = ['E2E Production', 'E2E Sandbox'];

	it('runs only in the merge queue', () => {
		assert.deepEqual(Object.keys(workflow.on), ['merge_group']);
	});

	it('reports each AWS E2E required check under the name pr-e2e.yml gives it', () => {
		const names = (jobs) =>
			Object.values(jobs)
				.map((job) => job.name)
				.filter((name) => ruleset.includes(name))
				.sort();
		assert.deepEqual(names(workflow.jobs), ruleset);
		assert.deepEqual(names(prE2e.jobs), ruleset);
		for (const job of Object.values(workflow.jobs)) {
			const step = job.steps.find((s) => String(s.run ?? '').includes('merge-queue-cloud-result.mjs'));
			assert.ok(step, `${job.name} doesn't run merge-queue-cloud-result.mjs`);
			assert.ok(step.run.includes(`'${job.name}'`), `${job.name} checks another check's result`);
		}
	});

	it('reads checks and PRs, and gets no AWS credentials', () => {
		for (const job of Object.values(workflow.jobs)) {
			const permissions = { ...workflow.permissions, ...job.permissions };
			assert.equal(permissions['id-token'], undefined);
			assert.equal(job.environment, undefined);
			for (const [scope, level] of Object.entries(permissions)) {
				assert.equal(level, 'read', `${job.name}: ${scope} is ${level}`);
			}
		}
	});
});
