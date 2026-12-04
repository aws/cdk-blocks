// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Runs the "Pack the build output" step of .github/actions/save-build in a
// scratch git repository, with the tar the job runs on (Local Build and Checks
// runs this on ubuntu-latest, whose GNU tar refuses options it ignores). zstd is
// shimmed to `cat` when it is not installed, so the test also runs locally.
//
// Run: node --test scripts/ci/save-build.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ACTION = fileURLToPath(new URL('../../.github/actions/save-build/action.yml', import.meta.url));
const pack = parse(readFileSync(ACTION, 'utf8')).runs.steps.find((s) => s.name === 'Pack the build output');
const dirs = [];
after(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo() {
	const dir = mkdtempSync(join(tmpdir(), 'save-build-'));
	dirs.push(dir);
	const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir }).status, 0, `git ${args.join(' ')}`);
	git('init', '-q');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'test');
	mkdirSync(join(dir, 'packages/a/src'), { recursive: true });
	writeFileSync(join(dir, 'packages/a/src/index.ts'), 'export {};\n');
	writeFileSync(join(dir, 'packages/a/package.json'), '{}\n');
	git('add', '.');
	git('commit', '-qm', 'init');
	return dir;
}

function run(dir) {
	const temp = mkdtempSync(join(tmpdir(), 'save-build-temp-'));
	dirs.push(temp);
	const bin = join(temp, 'bin');
	mkdirSync(bin);
	const hasZstd = spawnSync('sh', ['-c', 'command -v zstd']).status === 0;
	if (!hasZstd) {
		// zstd -T0 -3 -q -o FILE: write stdin to FILE.
		writeFileSync(join(bin, 'zstd'), '#!/bin/sh\nfor a; do out=$a; done\ncat > "$out"\n');
		chmodSync(join(bin, 'zstd'), 0o755);
	}
	const r = spawnSync('bash', ['-c', pack.run], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, RUNNER_TEMP: temp, PATH: `${bin}:${process.env.PATH}` },
	});
	const archive = join(temp, 'build-output.tar.zst');
	const list = () => {
		const cmd = hasZstd ? `zstd -dc '${archive}' | tar -tf -` : `tar -tf '${archive}'`;
		return spawnSync('bash', ['-c', cmd], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
	};
	return { ...r, list };
}

describe('save-build pack step', () => {
	it('packs the untracked build output and leaves node_modules out at any depth', () => {
		const dir = repo();
		mkdirSync(join(dir, 'packages/a/dist/bin'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/dist/index.js'), 'x\n');
		writeFileSync(join(dir, 'packages/a/dist/bin/cli.js'), '#!/usr/bin/env node\n');
		chmodSync(join(dir, 'packages/a/dist/bin/cli.js'), 0o755);
		mkdirSync(join(dir, 'packages/a/dist/node_modules/x'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/dist/node_modules/x/i.js'), 'x\n');
		mkdirSync(join(dir, 'node_modules/y'), { recursive: true });
		writeFileSync(join(dir, 'node_modules/y/i.js'), 'y\n');
		mkdirSync(join(dir, 'packages/a/node_modules/z'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/node_modules/z/i.js'), 'z\n');
		const r = run(dir);
		assert.equal(r.status, 0, r.stderr);
		const files = r.list().filter((f) => !f.endsWith('/'));
		assert.deepEqual(files, ['packages/a/dist/bin/cli.js', 'packages/a/dist/index.js']);
	});

	it('fails when the build changed a tracked file', () => {
		const dir = repo();
		mkdirSync(join(dir, 'packages/a/dist'), { recursive: true });
		writeFileSync(join(dir, 'packages/a/dist/index.js'), 'x\n');
		writeFileSync(join(dir, 'packages/a/src/index.ts'), 'export const changed = 1;\n');
		const r = run(dir);
		assert.notEqual(r.status, 0);
		assert.match(r.stdout, /changed tracked files/);
	});

	it('fails when there is nothing to ship', () => {
		const dir = repo();
		const r = run(dir);
		assert.notEqual(r.status, 0);
		assert.match(r.stdout, /nothing to ship/);
	});
});
