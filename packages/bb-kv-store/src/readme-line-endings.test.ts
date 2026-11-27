// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The README snippet check (`scripts/generate-readme-test.mjs` and the
 * `readme.generated.test.ts` it writes) on a README.md with CRLF line endings,
 * as a Windows checkout gives it. Both read the same snippets as from the LF
 * README: the same generated file, and a staleness check that passes.
 *
 * Each test works on a copy, so README.md itself is never rewritten.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));

/** README.md as a Windows checkout writes it. */
function crlfReadme(): string {
	return readFileSync(join(pkgDir, 'README.md'), 'utf8').replace(/\r?\n/g, '\r\n');
}

test('the build extracts the same README snippets when README.md has CRLF line endings', () => {
	const dir = mkdtempSync(join(tmpdir(), 'kv-readme-crlf-'));
	try {
		// The script finds README.md and src/ next to its own scripts/ folder.
		mkdirSync(join(dir, 'scripts'));
		mkdirSync(join(dir, 'src'));
		copyFileSync(
			join(pkgDir, 'scripts', 'generate-readme-test.mjs'),
			join(dir, 'scripts', 'generate-readme-test.mjs'),
		);
		for (const file of ['index.mock.ts', 'types.ts']) {
			copyFileSync(join(pkgDir, 'src', file), join(dir, 'src', file));
		}
		writeFileSync(join(dir, 'README.md'), crlfReadme());

		const result = spawnSync(process.execPath, [join(dir, 'scripts', 'generate-readme-test.mjs')], {
			encoding: 'utf8',
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			readFileSync(join(dir, 'src', 'readme.generated.test.ts'), 'utf8'),
			readFileSync(join(pkgDir, 'src', 'readme.generated.test.ts'), 'utf8'),
			'the snippets read from the CRLF README differ from the ones the build compiled (if README.md changed, build the package again)',
		);
	} finally {
		// Retries: on Windows a scanner can hold a just-written file open for a moment.
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test('the README staleness check passes when README.md has CRLF line endings', () => {
	// Inside the package, so the copied dist/ resolves the package's dependencies and module type.
	const dir = mkdtempSync(join(pkgDir, '.readme-crlf-'));
	try {
		cpSync(join(pkgDir, 'dist'), join(dir, 'dist'), {
			recursive: true,
			filter: (source) => !source.endsWith('.d.ts') && !source.endsWith('.map'),
		});
		writeFileSync(join(dir, 'README.md'), crlfReadme());

		// The file runs directly, not under `--test`, which would read its path as a glob.
		// NODE_TEST_CONTEXT, which this runner sets, is left out, so the child prints readable
		// TAP for the failure message instead of the serialized reports a runner child sends.
		const { NODE_TEST_CONTEXT: _, ...env } = process.env;
		const result = spawnSync(process.execPath, [join(dir, 'dist', 'readme.generated.test.js')], {
			encoding: 'utf8',
			env,
		});
		assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	} finally {
		// Retries: on Windows a scanner can hold a just-written file open for a moment.
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});
