// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/check-doc-paths.mjs: which Markdown files are scanned,
// which citations count as repository paths, and the historical-line exemption.
//
// Run: node --test scripts/check-doc-paths.test.mjs

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractCitedPaths, findDeadPaths, isScanned } from './check-doc-paths.mjs';

/** The resolved paths cited by `markdown`, as if it were the file `file`. */
const paths = (markdown, file = 'docs/DECISIONS.md') => extractCitedPaths(markdown, file).map(({ path }) => path);

describe('isScanned', () => {
	it('covers the contributor docs', () => {
		for (const file of [
			'AGENTS.md',
			'CONTRIBUTING.md',
			'docs/DECISIONS.md',
			'docs/design/compute-selection-api.md',
			'native/AGENTS.md',
			'native/kotlin/AGENTS.md',
			'packages/core/DESIGN.md',
			'packages/blocks/VPC-DESIGN.md',
		]) {
			assert.equal(isScanned(file), true, file);
		}
	});

	it('leaves customer docs and other Markdown alone', () => {
		for (const file of ['README.md', 'packages/core/README.md', 'packages/core/CHANGELOG.md', 'native/kotlin/README.md']) {
			assert.equal(isScanned(file), false, file);
		}
	});
});

describe('extractCitedPaths: Markdown links', () => {
	it('resolves a relative link against the directory of the file', () => {
		assert.deepEqual(paths('See [core](../packages/core/DESIGN.md).'), ['packages/core/DESIGN.md']);
		assert.deepEqual(paths('See [guide](guides/testing.md).'), ['docs/guides/testing.md']);
	});

	it('strips a fragment', () => {
		assert.deepEqual(paths('[x](../CONTRIBUTING.md#testing)'), ['CONTRIBUTING.md']);
	});

	it('strips a line suffix', () => {
		assert.deepEqual(paths('[x](../scripts/check-pr.mjs:12) [y](../scripts/check-pr.mjs:12-20)'), [
			'scripts/check-pr.mjs',
			'scripts/check-pr.mjs',
		]);
	});

	it('strips a link title and decodes escapes', () => {
		assert.deepEqual(paths('[x](design/my%20doc.md "Title")'), ['docs/design/my doc.md']);
	});

	it('resolves a root-absolute link against the repository root', () => {
		assert.deepEqual(paths('[x](/packages/core/README.md)'), ['packages/core/README.md']);
	});

	it('ignores URLs, mail addresses and pure anchors', () => {
		assert.deepEqual(
			paths('[a](https://example.com/packages/x) [b](http://example.com) [c](mailto:a@example.com) [d](#section)'),
			[],
		);
	});

	it('reads the target of a link whose text is a code span', () => {
		assert.deepEqual(paths('[`packages/core/DESIGN.md`](../packages/core/DESIGN.md)'), [
			'packages/core/DESIGN.md',
			'packages/core/DESIGN.md',
		]);
	});

	it('does not read a link out of a code span', () => {
		assert.deepEqual(paths('Call `handlers[name](event)` to dispatch.'), []);
	});

	it('reports the line and the text as written', () => {
		assert.deepEqual(extractCitedPaths('intro\n\n[x](design/a.md#top)', 'docs/README.md'), [
			{ line: 3, text: 'design/a.md#top', path: 'docs/design/a.md' },
		]);
	});
});

describe('extractCitedPaths: code spans', () => {
	it('takes a code span that starts with a top-level directory', () => {
		assert.deepEqual(
			paths('`packages/core/src/index.ts`, `scripts/`, `.github/workflows/ci.yml` and `test-apps/comprehensive`'),
			['packages/core/src/index.ts', 'scripts/', '.github/workflows/ci.yml', 'test-apps/comprehensive'],
		);
	});

	it('strips a line or symbol suffix', () => {
		assert.deepEqual(paths('`packages/core/src/index.ts:42` and `scripts/check-pr.mjs#L3`'), [
			'packages/core/src/index.ts',
			'scripts/check-pr.mjs',
		]);
	});

	it('takes the path of a command and drops its arguments', () => {
		assert.deepEqual(paths('Run `scripts/review-pr.sh 123`.'), ['scripts/review-pr.sh']);
	});

	it('ignores a code span that does not start with a top-level directory', () => {
		assert.deepEqual(paths('`src/index.ts`, `node scripts/check-pr.mjs`, `core/src/a.ts` and `aws/repo:packages/a.ts`'), []);
	});

	it('skips placeholders and globs', () => {
		assert.deepEqual(
			paths(
				'`packages/<pkg>/DESIGN.md` `packages/{core,blocks}/src` `packages/*/src/index.ts` `packages/core/…` `docs/.../a.md`',
			),
			[],
		);
	});

	it('skips generated and ignored directories', () => {
		assert.deepEqual(
			paths(
				'`packages/core/dist/index.js` `packages/core/node_modules/x` `test-apps/a/.cdk-blocks/state` `test-apps/a/cdk.out`',
			),
			[],
		);
	});

	it('reads a double-backtick code span', () => {
		assert.deepEqual(paths('``packages/core/README.md``'), ['packages/core/README.md']);
	});

	it('resolves src/ against the package in a package design doc', () => {
		assert.deepEqual(paths('`src/runtime/index.ts`', 'packages/bb-database/DESIGN.md'), [
			'packages/bb-database/src/runtime/index.ts',
		]);
		assert.deepEqual(paths('`src/vpc.ts`', 'packages/blocks/VPC-DESIGN.md'), ['packages/blocks/src/vpc.ts']);
	});
});

describe('extractCitedPaths: fenced code blocks', () => {
	it('skips backtick and tilde fences', () => {
		const markdown = [
			'`scripts/a.mjs`',
			'```sh',
			'cat `packages/gone/a.ts` [x](gone.md)',
			'```',
			'~~~',
			'`packages/gone/b.ts`',
			'~~~',
			'`scripts/b.mjs`',
		].join('\n');
		assert.deepEqual(paths(markdown), ['scripts/a.mjs', 'scripts/b.mjs']);
	});

	it('closes a fence only on a marker at least as long as the opener', () => {
		const markdown = ['````md', '```', '`packages/gone/a.ts`', '```', '````', '`scripts/a.mjs`'].join('\n');
		assert.deepEqual(paths(markdown), ['scripts/a.mjs']);
	});
});

describe('extractCitedPaths: historical lines', () => {
	it('exempts a line that says the path is gone', () => {
		for (const line of [
			'The `packages/bb-data` package was removed.',
			'`scripts/copy-docs.mjs` was deleted in #12.',
			'`packages/console` was renamed to `packages/admin-ui`.',
			'`packages/bb-data` was replaced by `packages/bb-database`.',
			'Formerly [the guide](guides/old.md).',
			'`docs/tech-design/` (since REMOVED)',
		]) {
			assert.deepEqual(paths(line), [], line);
		}
	});

	it('exempts only that line', () => {
		assert.deepEqual(paths('`packages/bb-data` was removed.\n`packages/bb-data/src/a.ts`'), ['packages/bb-data/src/a.ts']);
	});

	it('does not match the keyword inside another word', () => {
		assert.deepEqual(paths('The unremoved `packages/core/a.ts`.'), ['packages/core/a.ts']);
	});
});

describe('findDeadPaths', () => {
	it('returns the citations whose path does not exist', () => {
		const docs = { 'docs/a.md': '`packages/core/a.ts`\n[x](b.md)\n`scripts/gone.mjs`' };
		const existing = new Set(['packages/core/a.ts', 'docs/b.md']);
		assert.deepEqual(
			findDeadPaths(
				Object.keys(docs),
				(file) => docs[file],
				(path) => existing.has(path),
			),
			[{ file: 'docs/a.md', line: 3, text: 'scripts/gone.mjs', path: 'scripts/gone.mjs' }],
		);
	});

	it('accepts a code-span path that exists beside the citing file', () => {
		const docs = { 'native/kotlin/AGENTS.md': 'run `scripts/sync-version.sh`, then `scripts/gone.sh`' };
		const existing = new Set(['native/kotlin/scripts/sync-version.sh']);
		const dead = findDeadPaths(
			Object.keys(docs),
			(file) => docs[file],
			(path) => existing.has(path),
		);
		assert.deepEqual(
			dead.map(({ text }) => text),
			['scripts/gone.sh'],
		);
	});
});
