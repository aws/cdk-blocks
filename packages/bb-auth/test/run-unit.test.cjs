// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

function run(root, file, extra = {}) {
	const env = { ...process.env };
	for (const key of ['NODE_TEST_CONTEXT', 'UPDATE_MIGRATE_FIXTURES', 'BLOCKS_NATIVE_SHAPE_SPEC', 'CDK_OUTDIR', 'CDK_PERF_COUNTERS_FILE']) {
		delete env[key];
	}
	return spawnSync(process.execPath, [join(__dirname, 'run-unit.cjs'), '--test', file], {
		cwd: root, env: { ...env, ...extra }, encoding: 'utf8',
	});
}

test('test files and their children use private working directories before module evaluation', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'auth-test-runner-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const name of ['first', 'second']) {
		writeFileSync(join(root, `${name}.test.cjs`), `
			const { execFileSync } = require('node:child_process');
			const { writeFileSync } = require('node:fs');
			const { join } = require('node:path');
			const preload = ${JSON.stringify(join(__dirname, 'run-unit.cjs'))};
			const child = execFileSync(process.execPath, ['--require', preload, '-p', 'process.cwd()'], { encoding: 'utf8' }).trim();
			writeFileSync(join(__dirname, '${name}.json'), JSON.stringify([process.cwd(), child]));
			require('node:test').test('fixture', () => {
				if (process.env.FIXTURE_FAIL && '${name}' === 'second') throw new Error('intentional fixture failure');
			});
		`);
	}
	const result = run(root, '*.test.cjs');
	assert.equal(result.status, 0, result.stdout + result.stderr);
	const dirs = ['first', 'second'].map((name) => {
		const [cwd, child] = JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'));
		assert.equal(child, cwd);
		assert.notEqual(cwd, root);
		return cwd;
	});
	assert.notEqual(dirs[0], dirs[1]);
	assert.deepEqual(readdirSync(join(root, 'temp')), []);
	const failure = run(root, '*.test.cjs', { FIXTURE_FAIL: '1' });
	assert.notEqual(failure.status, 0);
	assert.match(failure.stdout, /intentional fixture failure/);
	assert.deepEqual(readdirSync(join(root, 'temp')), []);
	const serial = run(root, '*.test.cjs', { UPDATE_MIGRATE_FIXTURES: '1' });
	assert.equal(serial.status, 0, serial.stdout + serial.stderr);
	for (const name of ['first', 'second']) {
		assert.deepEqual(JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8')), [root, root]);
	}
});

test('synth children keep relative outputs in dist for serial runs and in the file cwd for isolated runs', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'auth-test-runner-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const mode of [{ CDK_OUTDIR: 'cdk.out' }, {}]) {
		const result = run(root, join(__dirname, 'synth-cwd.fixture.mjs'), { BB_AUTH_UNIT_FILE_DIR: root, ...mode });
		assert.equal(result.status, 0, result.stdout + result.stderr);
	}
});
