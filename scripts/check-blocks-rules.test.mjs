// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/check-blocks-rules.ts.
// Run: node --test scripts/check-blocks-rules.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

const SCRIPTS_DIR = import.meta.dirname;
const REPO_ROOT = join(SCRIPTS_DIR, '..');
const GUARD_SRC = join(SCRIPTS_DIR, 'check-blocks-rules.ts');
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

function runGuardOnFixture(files) {
	const dir = mkdtempSync(join(tmpdir(), 'blocks-rules-'));
	try {
		const scriptsDir = join(dir, 'scripts');
		mkdirSync(scriptsDir, { recursive: true });
		copyFileSync(GUARD_SRC, join(scriptsDir, 'check-blocks-rules.ts'));
		symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');

		for (const [relPath, content] of Object.entries(files)) {
			const full = join(dir, relPath);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content, 'utf-8');
		}

		try {
			const stdout = execFileSync(TSX_BIN, [join(scriptsDir, 'check-blocks-rules.ts'), '--all', '--json'], {
				cwd: dir,
				encoding: 'utf-8',
			});
			return { exitCode: 0, ...JSON.parse(stdout) };
		} catch (err) {
			if (!err.stdout) throw err;
			return { exitCode: err.status ?? 1, ...JSON.parse(err.stdout) };
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('check-blocks-rules', () => {
	it('BB001: flags missing synthGuard stub in index.cdk.ts and passes when present', () => {
		const bad = runGuardOnFixture({
			'packages/bb-demo/src/index.mock.ts': `
				export class Demo {
					async get(id: string) { return id; }
				}
			`,
			'packages/bb-demo/src/index.cdk.ts': `
				export class Demo {}
			`,
		});
		assert.equal(bad.exitCode, 1);
		assert.equal(bad.diagnostics[0].ruleId, 'BB001');
		assert.match(bad.diagnostics[0].fix, /synthGuard\('Demo', 'get'\)/);

		const good = runGuardOnFixture({
			'packages/bb-demo/src/index.mock.ts': `
				export class Demo {
					async get(id: string) { return id; }
				}
			`,
			'packages/bb-demo/src/index.cdk.ts': `
				export class Demo {
					get(..._args: unknown[]): never { return synthGuard('Demo', 'get'); }
				}
			`,
		});
		assert.equal(good.exitCode, 0);
		assert.equal(good.violations, 0);
	});

	it('BB002: flags raw throw new Error() in BB runtime and allows blocksError()', () => {
		const bad = runGuardOnFixture({
			'packages/bb-demo/src/index.aws.ts': `
				export function fail() {
					throw new Error('boom');
				}
			`,
		});
		assert.equal(bad.exitCode, 1);
		assert.equal(bad.diagnostics[0].ruleId, 'BB002');
		assert.match(bad.diagnostics[0].fix, /blocksError/);

		const good = runGuardOnFixture({
			'packages/bb-demo/src/index.aws.ts': `
				export function fail() {
					throw blocksError('NOT_FOUND', 'missing');
				}
			`,
		});
		assert.equal(good.exitCode, 0);
		const goodCdkHelper = runGuardOnFixture({
			'packages/bb-demo/src/cdk/federation.ts': `
				export function failSynth() {
					throw new Error('synth-time config error');
				}
			`,
		});
		assert.equal(goodCdkHelper.exitCode, 0);
	});

	it('BB003: flags enumerable Error.cause', () => {
		const bad = runGuardOnFixture({
			'packages/bb-demo/src/errors.ts': `
				export function wrap(err: unknown) {
					return new Error('failed', { cause: err });
				}
			`,
		});
		assert.equal(bad.exitCode, 1);
		assert.equal(bad.diagnostics[0].ruleId, 'BB003');
	});

	it('BB004: flags handler.addEnvironment() in packages/', () => {
		const bad = runGuardOnFixture({
			'packages/bb-demo/src/index.cdk.ts': `
				export function wire(handler: { addEnvironment: (k: string, v: string) => void }) {
					handler.addEnvironment('FOO', 'bar');
				}
			`,
		});
		assert.equal(bad.exitCode, 1);
		assert.equal(bad.diagnostics[0].ruleId, 'BB004');
		assert.match(bad.diagnostics[0].fix, /registerConfig/);
	});

	it('BB005: flags RawRoute at root "/" and allows "/api/items"', () => {
		const bad = runGuardOnFixture({
			'packages/bb-demo/src/index.ts': `
				export const r = new RawRoute(scope, '/', async () => {});
			`,
		});
		assert.equal(bad.exitCode, 1);
		assert.equal(bad.diagnostics[0].ruleId, 'BB005');

		const good = runGuardOnFixture({
			'packages/bb-demo/src/index.ts': `
				export const r = new RawRoute(scope, '/api/items', async () => {});
			`,
		});
		assert.equal(good.exitCode, 0);
	});

	it('BB006: flags top-level await in app index.ts but allows dynamic import in index.cdk.ts', () => {
		const bad = runGuardOnFixture({
			'test-apps/demo/aws-blocks/index.ts': `
				const val = await store.get('k');
				export { val };
			`,
		});
		assert.equal(bad.exitCode, 1);
		assert.equal(bad.diagnostics[0].ruleId, 'BB006');

		const good = runGuardOnFixture({
			'test-apps/demo/aws-blocks/index.cdk.ts': `
				const app = await import('./index.js');
				export { app };
			`,
		});
		assert.equal(good.exitCode, 0);
	});
});
