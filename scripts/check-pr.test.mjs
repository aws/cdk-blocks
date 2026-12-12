// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Run: node --test scripts/check-pr.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
	ADVISORY_CHECKS,
	CHANGESET_GUARDS,
	CI_ONLY,
	INVARIANTS_WORKSPACE,
	STATIC_CHECKS,
	failureReport,
	plan,
	workspaceOf,
} from './check-pr.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const workflow = (name) => parse(readFileSync(`${ROOT}.github/workflows/${name}`, 'utf-8'));
const runLines = (job) => job.steps.flatMap((step) => (typeof step.run === 'string' ? step.run.split('\n') : []));

describe('check:pr runs what CI runs', () => {
	it('names every `npm run` step of the Local Build and Checks job', () => {
		const job = workflow('pr-checks.yml').jobs['local-build'];
		const inCi = runLines(job).flatMap((line) => {
			const match = line.trim().match(/^npm run ([\w:-]+)$/);
			return match ? [match[1]] : [];
		});
		const known = [...ADVISORY_CHECKS, ...STATIC_CHECKS, ...Object.keys(CI_ONLY)];
		assert.deepEqual(
			[...inCi].sort(),
			[...known].sort(),
			'a check added to or removed from the local-build job must be added to or removed from scripts/check-pr.mjs',
		);
	});

	it('keeps the advisory and blocking split of that job', () => {
		const job = workflow('pr-checks.yml').jobs['local-build'];
		const advisory = job.steps
			.filter((step) => step['continue-on-error'] === true && /^npm run /.test(step.run ?? ''))
			.map((step) => step.run.replace('npm run ', ''));
		assert.deepEqual(advisory, ADVISORY_CHECKS);
	});

	it('runs every changeset guard of changeset-check.yml', () => {
		const jobs = Object.values(workflow('changeset-check.yml').jobs);
		const inCi = jobs.flatMap(runLines).flatMap((line) => {
			const match = line.match(/scripts\/changeset-guard\.ts ([\w-]+)/);
			return match ? [match[1]] : [];
		});
		assert.deepEqual([...new Set(inCi)].sort(), [...CHANGESET_GUARDS].sort());
	});

	it('names root scripts that exist', () => {
		const { scripts } = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf-8'));
		for (const name of [...ADVISORY_CHECKS, ...STATIC_CHECKS, 'build', 'test:e2e:local']) {
			assert.equal(typeof scripts[name], 'string', `root package.json has no script ${name}`);
		}
	});
});

describe('workspaceOf', () => {
	const workspaces = ['packages/core', 'test-apps/comprehensive', 'test-apps/comprehensive/cdk-blocks'];

	it('picks the innermost workspace', () => {
		assert.equal(workspaceOf('test-apps/comprehensive/cdk-blocks/index.ts', workspaces), 'test-apps/comprehensive/cdk-blocks');
		assert.equal(workspaceOf('test-apps/comprehensive/test/a.test.ts', workspaces), 'test-apps/comprehensive');
	});

	it('does not match a sibling that shares a prefix', () => {
		assert.equal(workspaceOf('packages/core-extra/src/a.ts', workspaces), undefined);
		assert.equal(workspaceOf('docs/README.md', workspaces), undefined);
	});
});

describe('plan', () => {
	const workspaces = ['packages/core', 'packages/bb-kv-store', INVARIANTS_WORKSPACE];
	const names = (steps) => steps.map((step) => step.name);

	it('builds first and tests the changed workspace plus the invariant suites', () => {
		const steps = names(plan(['packages/bb-kv-store/src/index.aws.ts'], workspaces));
		assert.equal(steps[0], 'build');
		assert.deepEqual(
			steps.filter((name) => name.startsWith('test ')),
			['test packages/bb-kv-store', `test ${INVARIANTS_WORKSPACE}`],
		);
	});

	it('runs no unit tests for a change outside every workspace, and still runs the static checks and guards', () => {
		const steps = names(plan(['docs/README.md'], workspaces));
		assert.deepEqual(
			steps.filter((name) => name.startsWith('test ')),
			[],
		);
		for (const name of [...STATIC_CHECKS, ...CHANGESET_GUARDS]) assert.ok(steps.includes(name), name);
	});

	it('adds the local end-to-end suite only on request', () => {
		assert.ok(!names(plan([], workspaces)).includes('test:e2e:local'));
		assert.equal(names(plan([], workspaces, { e2e: true })).at(-1), 'test:e2e:local');
	});
});

describe('failureReport', () => {
	const filler = Array.from({ length: 200 }, (_, i) => `    ok ${i} - passing test ${i}`).join('\n');
	const tap = [
		'# Subtest: npm run spec output streams',
		'    # Subtest: unset: the legacy output is unchanged',
		'    not ok 1 - unset: the legacy output is unchanged',
		'      ---',
		"      error: 'Expected values to be strictly equal'",
		'      ...',
		'not ok 68 - npm run spec output streams',
		filler,
		'# tests 789',
		'# fail 1',
		'npm error Lifecycle script `test` failed with error:',
	].join('\n');

	it('names the failing test although it sits hundreds of lines above the end', () => {
		const report = failureReport(tap, 60);
		assert.match(report, /not ok 1 - unset: the legacy output is unchanged/);
		assert.match(report, /Expected values to be strictly equal/);
		assert.match(report, /# fail 1/);
	});

	it('shows the failing leaf once, not the suites that contain it', () => {
		const report = failureReport(tap, 60);
		assert.equal(report.split('not ok 68 - npm run spec output streams').length - 1, 1);
		assert.equal(report.split('…\n').length - 1, 1);
	});

	it('falls back to the end of the output when no test is named', () => {
		const build = `${filler}\nsrc/index.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.`;
		const report = failureReport(build, 3);
		assert.equal(report.split('\n').length, 3);
		assert.match(report, /TS2322/);
	});
});
