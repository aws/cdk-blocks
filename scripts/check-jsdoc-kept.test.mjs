// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/check-jsdoc-kept.mjs: which declarations are tracked
// and which JSDoc changes count as lost documentation.
//
// Run: node --test scripts/check-jsdoc-kept.test.mjs

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { documentedSymbols, lostDocs } from './check-jsdoc-kept.mjs';

/** Findings for one file changed from `base` to `head`, as `symbol: lost` lines. */
function lost(base, head) {
	return lostDocs(documentedSymbols(base, 'a.ts'), documentedSymbols(head, 'a.ts')).map(
		(finding) => `${finding.symbol}: ${finding.lost}`,
	);
}

const LONG_DOC = [
	'/**',
	' * Reads the value stored under a key.',
	' *',
	' * Reads are strongly consistent. Missing keys resolve to undefined rather than throwing,',
	' * so callers can tell "absent" from "failed".',
	' */',
].join('\n');

describe('documentedSymbols', () => {
	// Prevents the check from going blind to a kind of customer-visible declaration.
	it('keys exported declarations and their public members', () => {
		const symbols = documentedSymbols(
			[
				'/** f */ export function f(a: string) {}',
				'/** C */ export class KVStore {',
				'  /** ctor */ constructor(name: string) {}',
				'  /** get */ get(key: string) {}',
				'  /** size */ get size() { return 0; }',
				'  /** field */ readonly field = 1;',
				'}',
				'/** I */ export interface EmailMessage { /** to */ to: string; /** opts */ opts: { /** cc */ cc: string }; }',
				'/** T */ export type Options = { /** ttl */ ttl: number };',
				'/** E */ export enum Mode { /** on */ On, Off }',
				'/** c */ export const LIMIT = 1, OTHER = 2;',
				'/** later */ function later() {}',
				'export { later };',
			].join('\n'),
			'a.ts',
		);
		assert.deepEqual(
			[...symbols.keys()],
			[
				'f',
				'KVStore',
				'KVStore.constructor',
				'KVStore.get',
				'KVStore.size',
				'KVStore.field',
				'EmailMessage',
				'EmailMessage.to',
				'EmailMessage.opts',
				'EmailMessage.opts.cc',
				'Options',
				'Options.ttl',
				'Mode',
				'Mode.On',
				'Mode.Off',
				'LIMIT',
				'OTHER',
				'later',
			],
		);
		assert.equal(symbols.get('Mode.Off').docLength, 0, 'Mode.Off has no JSDoc, so its docLength must be 0');
		assert.deepEqual(symbols.get('KVStore.get').params, ['key']);
	});

	// Prevents failures on documentation customers never see.
	it('ignores non-exported declarations and private members', () => {
		const symbols = documentedSymbols(
			[
				'import { a } from "./a.js";',
				'/** hidden */ function hidden() {}',
				'/** Hidden */ interface Hidden { /** a */ a: string }',
				'/** C */ export class C {',
				'  /** secret */ private secret = 1;',
				'  /** hash */ #hash = 2;',
				'  /** helper */ private helper() {}',
				'  /** kept */ protected kept() {}',
				'}',
			].join('\n'),
			'a.ts',
		);
		assert.deepEqual([...symbols.keys()], ['C', 'C.kept']);
	});

	// Prevents an overload's JSDoc from being compared against a different overload's.
	it('keys overloads by name and position', () => {
		const symbols = documentedSymbols(
			[
				'/** one */ export function parse(a: string): string;',
				'/** two, the longer one */ export function parse(a: number): number;',
				'export function parse(a: unknown): unknown { return a; }',
				'export interface Api { /** x */ call(a: string): void; /** y */ call(a: number): void; }',
			].join('\n'),
			'a.ts',
		);
		assert.deepEqual([...symbols.keys()], ['parse', 'parse#2', 'parse#3', 'Api', 'Api.call', 'Api.call#2']);
		assert.equal(symbols.get('parse#2').docLength, 'two, the longer one'.length);
		assert.equal(symbols.get('parse#3').docLength, 0);
	});

	// Prevents a reformatted comment from being reported as a shortened one.
	it('measures JSDoc length without comment markers or indentation', () => {
		const oneLine = documentedSymbols('/** Reads a value. Never throws. */ export const a = 1;', 'a.ts');
		const wrapped = documentedSymbols('/**\n\t * Reads a value.\n\t *   Never throws.\n\t */\nexport const a = 1;', 'a.ts');
		assert.equal(oneLine.get('a').docLength, wrapped.get('a').docLength);
	});
});

describe('lostDocs', () => {
	// Prevents hover documentation from disappearing in a refactor.
	it('reports a removed JSDoc block', () => {
		assert.deepEqual(lost(`${LONG_DOC}\nexport function get(key: string) {}`, 'export function get(key: string) {}'), [
			'get: the whole JSDoc block was removed',
		]);
	});

	it('reports a removed JSDoc block on an interface property', () => {
		assert.deepEqual(
			lost(
				'export interface EmailMessage {\n\t/** Recipient address. */\n\tto: string;\n}',
				'export interface EmailMessage { to: string }',
			),
			['EmailMessage.to: the whole JSDoc block was removed'],
		);
	});

	it('reports a removed JSDoc block on one overload only', () => {
		assert.deepEqual(
			lost(
				'/** one */ export function parse(a: string): string;\n/** two */ export function parse(a: number): number;',
				'/** one */ export function parse(a: string): string;\nexport function parse(a: number): number;',
			),
			['parse#2: the whole JSDoc block was removed'],
		);
	});

	// Prevents a detailed docstring from being stripped down to a one-line summary.
	it('reports a JSDoc cut to less than a quarter of its length', () => {
		const findings = lost(
			`${LONG_DOC}\nexport function get(key: string) {}`,
			'/** Reads a value. */\nexport function get(key: string) {}',
		);
		assert.equal(findings.length, 1);
		assert.match(findings[0], /^get: the JSDoc was cut from \d+ to 14 characters, less than a quarter of what it was$/);
	});

	it('accepts a JSDoc that was reworded to a similar length', () => {
		assert.deepEqual(
			lost(
				'/** Reads the value stored under a key, or undefined. */ export function get(key: string) {}',
				'/** Returns the stored value, or undefined. */ export function get(key: string) {}',
			),
			[],
		);
	});

	// Prevents the check from blocking a rewrite of documentation that describes a signature that is gone.
	it('accepts a shorter JSDoc and a dropped @returns when the signature changed', () => {
		assert.deepEqual(
			lost(
				`${LONG_DOC.replace(' */', ' * @returns Every entry.\n */')}\nexport function scan(): AsyncIterable<string> {}`,
				'/** Lists a page. */\nexport function scan(): Page<string> {}',
			),
			[],
		);
		assert.deepEqual(
			lost(`${LONG_DOC}\nexport const DEFAULT_STAGE = 'sandbox';`, "/** Local first. */\nexport const DEFAULT_STAGE = 'local';"),
			[],
		);
	});

	it('still reports a removed JSDoc block when the signature changed', () => {
		assert.deepEqual(lost(`${LONG_DOC}\nexport function get(key: string) {}`, 'export function get(key: number) {}'), [
			'get: the whole JSDoc block was removed',
		]);
	});

	it('treats a changed function body or added member as the same signature', () => {
		assert.equal(
			lost(`${LONG_DOC}\nexport function get() { return 1; }`, '/** Reads. */\nexport function get() { return 2; }').length,
			1,
		);
		assert.equal(
			lost(`${LONG_DOC}\nexport interface Options {\n\ta: string;\n}`, '/** Options. */\nexport interface Options {\n\ta: string;\n\tb: string;\n}')
				.length,
			1,
		);
	});

	it('accepts a declaration replaced by another kind of declaration', () => {
		assert.deepEqual(
			lost(`${LONG_DOC}\nexport class Secret {}`, 'class SecretImpl {}\nexport type Secret = Omit<SecretImpl, "put">;'),
			[],
		);
	});

	it('accepts @param written without the leading underscore of an unused parameter', () => {
		assert.deepEqual(
			lost(
				'/** Reads.\n * @param _options Read options.\n */ export function get(_options?: object) {}',
				'/** Reads.\n * @param options Read options.\n */ export function get(_options?: object) {}',
			),
			[],
		);
	});

	// Prevents a file description from being reported as the lost JSDoc of the first export below it.
	it('accepts a file-opening JSDoc that an import now separates from the first export', () => {
		const header = '// license\n\n/**\n * What this module is for, at some length.\n */\n';
		assert.deepEqual(lost(`${header}export const SOURCE = 1;`, `${header}import { a } from './a.js';\n\nexport const SOURCE = a;`), []);
		assert.deepEqual(lost(`${header}export const SOURCE = 1;`, "import { a } from './a.js';\n\nexport const SOURCE = a;"), [
			'SOURCE: the whole JSDoc block was removed',
		]);
	});

	it('reports a JSDoc that a new declaration now separates from its own', () => {
		assert.deepEqual(
			lost(
				`export const first = 1;\n${LONG_DOC}\nexport function get() {}`,
				`export const first = 1;\n${LONG_DOC}\n/** Limit. */\nexport const LIMIT = 1;\n\nexport function get() {}`,
			),
			['get: the whole JSDoc block was removed'],
		);
	});

	// Prevents parameter, return, error and example documentation from being dropped while the summary stays.
	it('reports each tag kind that was dropped', () => {
		const base = [
			'/**',
			' * Reads a value.',
			' * @param key The key to read.',
			' * @param options Read options.',
			' * @returns The value.',
			' * @throws When the store is unreachable.',
			' * @example',
			' * await get("a");',
			' */',
			'export function get(key: string, options?: object) {}',
		].join('\n');
		const head = [
			'/**',
			' * Reads a value. Reads are strongly consistent and never return stale data to the caller.',
			' * @param options Read options, which now also carry the timeout for the request.',
			' */',
			'export function get(key: string, options?: object) {}',
		].join('\n');
		assert.deepEqual(lost(base, head), [
			'get: `@param key` was removed but the parameter `key` is still there',
			'get: every `@returns` tag was removed',
			'get: every `@throws` tag was removed',
			'get: every `@example` tag was removed',
		]);
	});

	it('accepts one of several tags of a kind being removed, and @return for @returns', () => {
		assert.deepEqual(
			lost(
				'/** Reads.\n * @returns The value.\n * @example a()\n * @example b()\n */ export function get() {}',
				'/** Reads.\n * @return The value.\n * @example a()\n */ export function get() {}',
			),
			[],
		);
	});

	it('accepts a @param dropped together with its parameter', () => {
		assert.deepEqual(
			lost(
				'/** Reads.\n * @param key The key.\n * @param legacy Old flag.\n */ export function get(key: string, legacy: boolean) {}',
				'/** Reads.\n * @param key The key.\n */ export function get(key: string) {}',
			),
			[],
		);
	});

	it('accepts an extended JSDoc', () => {
		assert.deepEqual(
			lost(
				'/** Reads a value. */ export function get(key: string) {}',
				`${LONG_DOC.replace(' */', ' * @param key The key.\n */')}\nexport function get(key: string) {}`,
			),
			[],
		);
	});

	// Prevents the check from blocking deletions and renames, where there is no declaration left to document.
	it('accepts a deleted declaration', () => {
		assert.deepEqual(lost(`${LONG_DOC}\nexport function get() {}\n/** Other. */ export const a = 1;`, '/** Other. */ export const a = 1;'), []);
	});

	it('accepts a renamed declaration, with or without its JSDoc', () => {
		assert.deepEqual(lost(`${LONG_DOC}\nexport function get() {}`, 'export function read() {}'), []);
		assert.deepEqual(
			lost(
				'export class Store {\n\t/** Reads. */\n\tget() {}\n}',
				'export class Store {\n\tread() {}\n}',
			),
			[],
		);
	});

	it('ignores JSDoc removed from private members and non-exported declarations', () => {
		assert.deepEqual(
			lost(
				`${LONG_DOC}\nfunction helper() {}\nexport class Store {\n${LONG_DOC}\nprivate read() {}\n}`,
				'function helper() {}\nexport class Store { private read() {} }',
			),
			[],
		);
	});

	it('accepts a declaration that never had a JSDoc block', () => {
		assert.deepEqual(lost('export function get() {}', 'export function get() {}'), []);
	});
});
