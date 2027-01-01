// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Runs the real steps/summary.mjs in a child against fixture cells and checks which runs write the
// `latest-main` baseline candidate, and that the report says the same.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const STEP = fileURLToPath(new URL('../summary.mjs', import.meta.url));

const TESTED = { task: 'auth-notes', template: 'demo', klass: 'scored', tests_passed: 5, tests_failed: 0, judge_score: 9 };
const UNTESTED = { task: 'auth-notes', template: 'demo', klass: 'agent_fail', tests_passed: 0, tests_failed: 0 };

function runSummary(cell, env = {}) {
	const root = mkdtempSync(join(tmpdir(), 'bench-summary-'));
	try {
		const cellDir = join(root, 'results', `bench-result-${cell.task}-${cell.template}`);
		mkdirSync(cellDir, { recursive: true });
		writeFileSync(join(cellDir, 'result.json'), JSON.stringify(cell));
		const aggregatePath = join(root, 'aggregate.json');
		const candidatePath = join(root, 'candidate.json');
		const child = spawnSync(process.execPath, [STEP], {
			encoding: 'utf-8',
			env: {
				PATH: process.env.PATH,
				RESULTS_DIR: join(root, 'results'),
				AGGREGATE_PATH: aggregatePath,
				BASELINE_CANDIDATE_PATH: candidatePath,
				BENCH_EVENT: 'push',
				BENCH_SHA: 'abc1234def',
				BENCH_JOB_RESULT: 'success',
				BENCH_BUILD_RESULT: 'success',
				...env,
			},
		});
		const read = (path) => (existsSync(path) ? readFileSync(path, 'utf-8') : null);
		return { status: child.status, report: child.stdout, aggregate: read(aggregatePath), candidate: read(candidatePath) };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function assertBaselineKept(run, reason) {
	assert.ok(run.aggregate, 'the commit-keyed aggregate is still written');
	assert.equal(run.candidate, null);
	assert.match(run.report, reason);
	assert.doesNotMatch(run.report, /: recorded as the new `main` baseline/);
}

describe('summary.mjs latest-main baseline candidate', () => {
	it('writes the aggregate as the candidate when a cell ran tests', () => {
		const run = runSummary(TESTED);
		assert.equal(run.status, 0);
		assert.ok(run.candidate);
		assert.equal(run.candidate, run.aggregate);
		assert.match(run.report, /: recorded as the new `main` baseline for `abc1234`/);
	});

	for (const name of ['BENCH_JOB_RESULT', 'BENCH_BUILD_RESULT']) {
		it(`writes no candidate when ${name} is cancelled, even though a cell ran tests`, () => {
			const run = runSummary(TESTED, { [name]: 'cancelled' });
			assert.equal(run.status, 0);
			assertBaselineKept(run, /NOT recorded as the `main` baseline \(the run was cancelled\)/);
		});
	}

	it('writes no candidate when no cell ran a test', () => {
		const run = runSummary(UNTESTED);
		assert.equal(run.status, 0);
		assertBaselineKept(run, /NOT recorded as the `main` baseline \(no cell ran any test\)/);
	});

	it('writes no candidate when the floor gate fails', () => {
		const run = runSummary({ ...TESTED, tests_passed: 1, tests_failed: 4 }, { BENCH_MIN_SCORE: '65' });
		assert.equal(run.status, 1);
		assertBaselineKept(run, /NOT recorded as the `main` baseline \(the floor gate failed\)/);
	});
});
