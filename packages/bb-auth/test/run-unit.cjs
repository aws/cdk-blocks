// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Keep node:test in charge of discovery, process isolation, reporting and exit status.
// Each file gets its own cwd because mock-data cleanup removes the entire local store.
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { availableParallelism } = require('node:os');
const { join, resolve } = require('node:path');

if (require.main === module) {
	// These modes write persistent/shared outputs. Keep their original cwd and ordering.
	const serial =
		process.env.UPDATE_MIGRATE_FIXTURES === '1' ||
		process.env.BLOCKS_NATIVE_SHAPE_SPEC ||
		process.env.CDK_OUTDIR ||
		process.env.CDK_PERF_COUNTERS_FILE;
	const parent = resolve('temp');
	if (!serial) mkdirSync(parent, { recursive: true });
	const dir = serial ? undefined : mkdtempSync(join(parent, 'auth-unit-'));
	try {
		// CDK synth and TypeScript checks can each need a large heap. Do not start a worker per CPU.
		const concurrency = dir ? Math.min(2, availableParallelism()) : 1;
		const flags = [...(dir ? ['--require', __filename] : []), `--test-concurrency=${concurrency}`];
		const result = spawnSync(process.execPath, [...flags, ...process.argv.slice(2)], {
			stdio: 'inherit',
			// Only this run's preload may designate a private file cwd, even for a nested runner.
			env: { ...process.env, BB_AUTH_UNIT_DIR: dir, BB_AUTH_UNIT_FILE_DIR: undefined },
		});
		if (result.error) throw result.error;
		process.exitCode = result.status ?? 1;
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	}
} else if (!process.execArgv.includes('--test')) {
	// --require runs before the test module and its imports. The coordinator must
	// keep its cwd to expand the original globs; only file processes change cwd.
	const dir = process.env.BB_AUTH_UNIT_DIR;
	if (dir) {
		process.chdir(mkdtempSync(join(dir, 'file-')));
		process.env.BB_AUTH_UNIT_FILE_DIR = process.cwd();
		delete process.env.BB_AUTH_UNIT_DIR;
	}
}
