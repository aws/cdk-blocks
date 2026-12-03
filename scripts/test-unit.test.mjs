// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./test-unit.mjs', import.meta.url));

test('runs the same npm workspace command and removes its private cache even on failure', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'test-unit-runner-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const npm = join(dir, 'npm.mjs');
	writeFileSync(npm, `console.log(JSON.stringify({args: process.argv.slice(2), cache: process.env.NODE_COMPILE_CACHE})); process.exitCode = 19;`);
	const env = { ...process.env, npm_execpath: npm };
	for (const key of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_V8_COVERAGE', 'NODE_OPTIONS']) delete env[key];
	const run = (extra) => {
		const result = spawnSync(process.execPath, [runner, '--', '--test-only'], { env: { ...env, ...extra }, encoding: 'utf8' });
		assert.equal(result.status, 19, result.stderr);
		const { args, cache } = JSON.parse(result.stdout);
		assert.deepEqual(args, ['run', 'test', '--workspaces', '--', '--test-only']);
		return cache;
	};
	const cache = run({});
	assert.ok(cache);
	assert.equal(existsSync(cache), false);
	const userCache = join(dir, 'user-cache');
	assert.equal(run({ NODE_COMPILE_CACHE: userCache }), userCache);
	assert.equal(existsSync(userCache), true);
	assert.equal(run({ NODE_DISABLE_COMPILE_CACHE: '1' }), undefined);
	assert.equal(run({ NODE_V8_COVERAGE: join(dir, 'coverage') }), undefined);
});
