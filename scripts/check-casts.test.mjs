// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { findCasts, ratchetProblems, scanCasts, updatedRatchet } from './check-casts.mjs';

const SCRIPT = resolve(import.meta.dirname, 'check-casts.mjs');
const TEMPLATE = 'packages/create-blocks-app/templates/default/cdk-blocks/index.ts';
const APP = 'test-apps/comprehensive/cdk-blocks/index.ts';
const TEST = 'test-apps/comprehensive/test/kv.test.ts';
const RATCHET = 'scripts/cast-ratchet.json';

const tempDirs = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function writeTree(files) {
	const root = mkdtempSync(join(tmpdir(), 'check-casts-'));
	tempDirs.push(root);
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), content);
	}
	return root;
}

function run(root, ...args) {
	const result = spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
	return { status: result.status, output: result.stdout + result.stderr };
}

function readRatchet(root) {
	return JSON.parse(readFileSync(join(root, RATCHET), 'utf8'));
}

function kinds(source, fileName = 'a.ts') {
	return findCasts(source, fileName).map(({ kind }) => kind);
}

describe('findCasts', () => {
	it('finds as any and the angle-bracket form, with the line', () => {
		assert.deepEqual(findCasts('const a = 1;\nconst b = store as any;\nconst c = <any>store;\n', 'a.ts'), [
			{ line: 2, kind: 'as any' },
			{ line: 3, kind: 'as any' },
		]);
	});

	it('finds a cast through unknown once, parenthesized or not', () => {
		assert.deepEqual(kinds('const a = store as unknown as Other;'), ['as unknown as']);
		assert.deepEqual(kinds('const a = (store as unknown) as Other;'), ['as unknown as']);
		assert.deepEqual(kinds('const a = <Other>(<unknown>store);'), ['as unknown as']);
	});

	it('does not count a cast to unknown alone, or a cast to a real type', () => {
		assert.deepEqual(kinds('const a = store as unknown;\nconst b = store as Other;\nconst c = [1] as const;'), []);
	});

	it('finds any in annotations, return types and type arguments', () => {
		const source = [
			'let a: any;',
			'function f(x: any): any { return x; }',
			'const m: Record<string, any> = {};',
			'const l = [] as any[];',
			'try {} catch (e: any) {}',
		].join('\n');
		assert.deepEqual(
			findCasts(source, 'a.ts').map(({ line, kind }) => `${line} ${kind}`),
			['1 any type', '2 any type', '2 any type', '3 any type', '4 any type', '5 any type'],
		);
	});

	it('ignores the word any in strings, templates, comments, identifiers and JSX text', () => {
		const source = [
			'// cast as any to make it compile',
			'/* x: any */',
			"const a = 'as any';",
			'const b = `value as unknown as ${a}: any`;',
			'const any = 1;',
			'const c = { any: any };',
			'const d = /as any/;',
		].join('\n');
		assert.deepEqual(kinds(source), []);
		assert.deepEqual(kinds('const e = <p>as any // @ts-ignore</p>;', 'a.tsx'), []);
	});

	it('finds casts in tsx', () => {
		assert.deepEqual(kinds('const e = <List items={items as any} />;', 'a.tsx'), ['as any']);
	});

	it('counts @ts-ignore always, explained or not', () => {
		assert.deepEqual(kinds('// @ts-ignore\nfoo();\n// @ts-ignore -- the type is wrong\nfoo();'), [
			'@ts-ignore',
			'@ts-ignore',
		]);
	});

	it('counts @ts-expect-error without an explanation', () => {
		const source = [
			'// @ts-expect-error',
			'foo(1);',
			'/* @ts-expect-error */',
			'foo(2);',
			'// @ts-expect-error --',
			'foo(3);',
			'// @ts-expect-error missing separator',
			'foo(4);',
		].join('\n');
		assert.deepEqual(
			findCasts(source, 'a.ts').map(({ line, kind }) => `${line} ${kind}`),
			['1 @ts-expect-error', '3 @ts-expect-error', '5 @ts-expect-error', '7 @ts-expect-error'],
		);
	});

	it('does not count @ts-expect-error that explains itself after -- or —', () => {
		const source = [
			'// @ts-expect-error -- put must be absent on a read-only secret',
			'secret.put("x");',
			'// @ts-expect-error — passkeys are off on this block',
			'auth.passkey();',
			'const e = (',
			'  <div>',
			'    {/* @ts-expect-error -- size is not a prop */}',
			'    <Box size={1} />',
			'  </div>',
			');',
		].join('\n');
		assert.deepEqual(kinds(source, 'a.tsx'), []);
	});

	it('does not count a directive that is only mentioned', () => {
		const source = [
			'// each `@ts-expect-error` below asserts a compile error',
			'/**',
			' * Carries @ts-ignore in prose.',
			' */',
			"const a = '// @ts-ignore';",
		].join('\n');
		assert.deepEqual(kinds(source), []);
	});

	it('finds a directive inside a block and after code on the same line', () => {
		assert.deepEqual(kinds('function f() {\n\tconst a = 1; // @ts-ignore\n\tfoo();\n}'), ['@ts-ignore']);
	});
});

describe('scanCasts', () => {
	it('scans ts and tsx under the three directories and nothing else', () => {
		const root = writeTree({
			[TEMPLATE]: 'export const a = 1 as any;',
			'packages/create-blocks-app/templates/react/src/App.tsx': 'export const b = <p>{c as any}</p>;',
			[APP]: 'const a: any = 1;\nconst b = a as unknown as string;',
			[TEST]: 'const fine = 1;',
			'packages/create-blocks-app/templates/nextjs/next-env.d.ts': 'declare const x: any;',
			'packages/create-blocks-app/templates/react/node_modules/dep/index.ts': 'export const a = 1 as any;',
			'packages/create-blocks-app/templates/react/client.js': 'const a = 1 as any;',
			'packages/bb-kv-store/src/index.ts': 'export const a = 1 as any;',
			'test-apps/comprehensive/src/main.ts': 'export const a = 1 as any;',
		});
		const found = scanCasts(root);
		assert.deepEqual(
			[...found].map(([file, casts]) => [file, casts.length]),
			[
				[TEMPLATE, 1],
				['packages/create-blocks-app/templates/react/src/App.tsx', 1],
				[APP, 2],
			],
		);
	});
});

describe('ratchetProblems', () => {
	const found = new Map([[APP, [{ line: 3, kind: 'as any' }, { line: 9, kind: '@ts-ignore' }]]]);

	it('passes when every count equals its entry', () => {
		assert.deepEqual(ratchetProblems(found, { [APP]: 2 }), []);
		assert.deepEqual(ratchetProblems(new Map(), {}), []);
	});

	it('reports a count above its entry, with the casts and the fix', () => {
		const [problem, ...rest] = ratchetProblems(found, { [APP]: 1 });
		assert.deepEqual(rest, []);
		assert.match(problem, /^test-apps\/comprehensive\/cdk-blocks\/index\.ts has 2 cast\(s\), 1 recorded in scripts\/cast-ratchet\.json/);
		assert.match(problem, /fix the type the cast works around, in the block's packages\/bb-\*\/src\/types\.ts/);
		assert.match(problem, /@ts-expect-error -- <why this must not compile>/);
		assert.match(problem, /line 3: as any\n {4}line 9: @ts-ignore/);
	});

	it('reports any cast in a file that has no entry', () => {
		const [problem] = ratchetProblems(new Map([[TEMPLATE, [{ line: 1, kind: 'any type' }]]]), {});
		assert.match(problem, /templates\/default\/cdk-blocks\/index\.ts has 1 cast\(s\), none recorded/);
	});

	it('reports a count below its entry, and an entry whose file is gone, with the update command', () => {
		const problems = ratchetProblems(found, { [APP]: 3, [TEST]: 1 });
		assert.equal(problems.length, 2);
		assert.match(problems[0], /index\.ts has 2 cast\(s\), fewer than the 3 recorded/);
		assert.match(problems[0], /Run 'node scripts\/check-casts\.mjs --update' and commit scripts\/cast-ratchet\.json/);
		assert.match(problems[1], /kv\.test\.ts has 0 cast\(s\), fewer than the 1 recorded/);
	});
});

describe('updatedRatchet', () => {
	const found = new Map([
		[TEST, [{ line: 1, kind: 'as any' }]],
		[APP, [{ line: 1, kind: 'as any' }, { line: 2, kind: 'as any' }]],
		[TEMPLATE, [{ line: 1, kind: 'as any' }]],
	]);

	it('lowers and removes entries, sorted, and never raises or adds one', () => {
		const next = updatedRatchet(found, { [TEST]: 4, [APP]: 1, 'test-apps/comprehensive/test/gone.test.ts': 2 });
		assert.deepEqual(Object.entries(next), [
			[APP, 1],
			[TEST, 1],
		]);
	});

	it('raises and adds entries with allowIncrease', () => {
		const next = updatedRatchet(found, { [TEST]: 4, [APP]: 1 }, true);
		assert.deepEqual(Object.entries(next), [
			[TEMPLATE, 1],
			[APP, 2],
			[TEST, 1],
		]);
	});
});

describe('check-casts command', () => {
	const tree = (ratchet, source = 'const a = 1 as any;\n') =>
		writeTree({ [RATCHET]: JSON.stringify(ratchet), [TEST]: source, [TEMPLATE]: 'export const ok = 1;\n' });

	it('exits 0 when the tree matches the ratchet', () => {
		const { status, output } = run(tree({ [TEST]: 1 }));
		assert.equal(status, 0, output);
		assert.match(output, /no new casts \(1 recorded/);
	});

	it('exits 1 on a planted cast in a template', () => {
		const root = tree({ [TEST]: 1 });
		writeFileSync(join(root, TEMPLATE), 'export const bad = {} as unknown as string;\n');
		const { status, output } = run(root);
		assert.equal(status, 1);
		assert.match(output, /templates\/default\/cdk-blocks\/index\.ts has 1 cast\(s\), none recorded/);
		assert.match(output, /line 1: as unknown as/);
	});

	it('--update lowers the entry and then passes', () => {
		const root = tree({ [TEST]: 3 });
		assert.equal(run(root).status, 1);
		const { status, output } = run(root, '--update');
		assert.equal(status, 0, output);
		assert.deepEqual(readRatchet(root), { [TEST]: 1 });
		assert.match(readFileSync(join(root, RATCHET), 'utf8'), /^\{\n\t"/);
	});

	it('--update does not record an increase, and still fails', () => {
		const root = tree({}, 'const a = 1 as any;\n');
		const { status, output } = run(root, '--update');
		assert.equal(status, 1);
		assert.match(output, /kv\.test\.ts has 1 cast\(s\), none recorded/);
		assert.deepEqual(readRatchet(root), {});
	});

	it('--update --allow-increase records an increase', () => {
		const root = tree({});
		const { status, output } = run(root, '--update', '--allow-increase');
		assert.equal(status, 0, output);
		assert.deepEqual(readRatchet(root), { [TEST]: 1 });
	});

	it('refuses --allow-increase without --update', () => {
		const { status, output } = run(tree({}), '--allow-increase');
		assert.equal(status, 1);
		assert.match(output, /--allow-increase only applies with --update/);
	});

	it('passes on this repository with the committed ratchet', () => {
		const { status, output } = run(resolve(import.meta.dirname, '..'));
		assert.equal(status, 0, output);
	});
});
