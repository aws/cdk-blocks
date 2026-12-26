// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

// Runs update-api-reports.sh on a fixture workspace in which `app` depends on
// `mid`, `mid` on `base`, and `alone` on nothing. `npx` is a stand-in for API
// Extractor that copies the declarations into the report.
describe('update-api-reports.sh', { skip: process.platform === 'win32' && 'the script needs bash' }, () => {
	let root;
	const write = (file, content) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), content);
	};
	const read = (file) => readFileSync(join(root, file), 'utf8');
	const update = () => {
		const { status, stdout, stderr } = spawnSync('bash', [join(root, 'scripts', 'update-api-reports.sh')], {
			encoding: 'utf8',
			env: { ...process.env, PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}` },
		});
		assert.strictEqual(stderr, '');
		return { status, extracted: [...stdout.matchAll(/^→ (.+)$/gm)].map((match) => match[1]) };
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'api-report-inputs-'));
		for (const script of ['update-api-reports.sh', 'api-report-inputs.mjs']) {
			mkdirSync(join(root, 'scripts'), { recursive: true });
			cpSync(join(import.meta.dirname, script), join(root, 'scripts', script));
		}
		write('bin/npx', '#!/usr/bin/env bash\ncat dist/index.d.ts >API.api.md\n');
		chmodSync(join(root, 'bin', 'npx'), 0o755);
		write('node_modules/.package-lock.json', '{}');
		for (const [name, dependencies] of Object.entries({ base: {}, mid: { base: '1' }, app: { mid: '1' }, alone: {} })) {
			write(`packages/${name}/package.json`, JSON.stringify({ name, dependencies }));
			write(`packages/${name}/api-extractor.json`, '{}');
			write(`packages/${name}/dist/index.d.ts`, `export declare const ${name}: 1;\n`);
		}
		assert.deepStrictEqual(update(), { status: 0, extracted: ['alone', 'app', 'base', 'mid'] });
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('extracts nothing when nothing changed, or only a test did', () => {
		assert.deepStrictEqual(update(), { status: 0, extracted: [] });
		write('packages/base/dist/index.test.d.ts', 'export {};\n');
		assert.deepStrictEqual(update(), { status: 0, extracted: [] });
	});

	it('extracts a changed package and everything that depends on it, directly or not', () => {
		write('packages/base/dist/index.d.ts', 'export declare const base: 2;\n');
		assert.deepStrictEqual(update(), { status: 0, extracted: ['app', 'base', 'mid'] });
		assert.strictEqual(read('packages/base/API.md'), 'export declare const base: 2;\n');
		assert.deepStrictEqual(update(), { status: 0, extracted: [] });
	});

	it('extracts every package after an install changed node_modules', () => {
		write('node_modules/.package-lock.json', '{"packages":{}}');
		assert.deepStrictEqual(update().extracted, ['alone', 'app', 'base', 'mid']);
	});

	it('writes an edited report again', () => {
		const report = read('packages/alone/API.md');
		write('packages/alone/API.md', 'edited\n');
		assert.deepStrictEqual(update(), { status: 0, extracted: ['alone'] });
		assert.strictEqual(read('packages/alone/API.md'), report);
	});

	it('extracts again when a build changed the declarations during the extraction', () => {
		const extractor = read('bin/npx');
		write('bin/npx', `${extractor}[ "\${PWD##*/}" != base ] || echo 'export declare const base: 3;' >dist/index.d.ts\n`);
		write('packages/base/dist/index.d.ts', 'export declare const base: 2;\n');
		assert.deepStrictEqual(update(), { status: 0, extracted: ['app', 'base', 'mid'] });
		assert.strictEqual(read('packages/base/API.md'), 'export declare const base: 2;\n');

		write('bin/npx', extractor);
		assert.deepStrictEqual(update(), { status: 0, extracted: ['app', 'base', 'mid'] });
		assert.strictEqual(read('packages/base/API.md'), 'export declare const base: 3;\n');
		assert.deepStrictEqual(update(), { status: 0, extracted: [] });
	});

	it('keeps failing for a package that has no build output', () => {
		rmSync(join(root, 'packages', 'alone', 'dist'), { recursive: true });
		assert.deepStrictEqual(update(), { status: 1, extracted: ['alone'] });
		assert.deepStrictEqual(update(), { status: 1, extracted: ['alone'] });
	});
});
