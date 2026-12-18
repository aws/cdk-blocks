// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Run: npx tsx --test scripts/api-report-rules.test.ts

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiReportProblems, apiReportWarnings, exceptionsWithoutReport } from './api-report-rules.ts';

const BB = 'packages/bb-thing/API.md';

function report(...members: string[]): string {
	return ['// @public', 'export class Thing extends Scope {', ...members.map((m) => `    ${m}`), '}', ''].join('\n');
}

describe('get answers null', () => {
	it('accepts Promise<… | null>, in either order and with nested unions', () => {
		const content = [
			report('get(key: string, options?: GetOptions): Promise<T | null>;'),
			'export interface Ref {',
			'    get(): Promise<null | string>;',
			'}',
			'export declare abstract class Base<T> {',
			'    abstract get<K>(key: K): Promise<Entry<T, K | undefined> | null>;',
			'}',
		].join('\n');
		assert.deepEqual(apiReportProblems(BB, content, {}), []);
	});

	it('reports a get that cannot answer null, with the line, the type and the fix', () => {
		const problems = apiReportProblems(BB, report('readonly bbName = "Thing";', 'get(key: string): Promise<T>;'), {});
		assert.equal(problems.length, 1);
		assert.match(problems[0], /^packages\/bb-thing\/API\.md:4: Thing\.get returns Promise<T> /);
		assert.match(problems[0], /Return Promise<… \| null>/);
		assert.match(problems[0], /npm run update:api/);
		assert.match(problems[0], /'bb-thing:Thing\.get'.*GET_EXCEPTIONS in scripts\/api-report-rules\.ts/);
	});

	it('does not take a null inside a type argument or a parameter for a null answer', () => {
		const content = report(
			'get(key: string | null): Promise<Entry<T | null>>;',
			'static get(options: {',
			'    key: string;',
			'    fallback?: (() => string) | null;',
			'}): Promise<string>;',
		);
		const problems = apiReportProblems(BB, content, {});
		assert.equal(problems.length, 2);
		assert.match(problems[0], /:3: Thing\.get returns Promise<Entry<T \| null>> /);
		assert.match(problems[1], /:4: Thing\.get returns Promise<string> /);
	});

	it('reports a synchronous get', () => {
		assert.match(apiReportProblems(BB, report('get(key: string): string | null;'), {})[0], /returns string \| null /);
	});

	it('checks interfaces, and names the interface', () => {
		const content = 'export interface ThingRef {\n    get(): Promise<string>;\n}\n';
		assert.match(apiReportProblems(BB, content, {})[0], /:2: ThingRef\.get returns Promise<string> /);
	});

	it('ignores other members whose name starts with get, and get outside a class or interface', () => {
		const content = [
			report('getMany(keys: string[]): Promise<T[]>;', 'get size(): number;', 'getter: () => Promise<T>;'),
			'export type Loose = {',
			'    get(): Promise<string>;',
			'};',
		].join('\n');
		assert.deepEqual(apiReportProblems(BB, content, {}), []);
	});

	it('allows an exception keyed by package and type', () => {
		const content = report('get(): Promise<T>;');
		assert.deepEqual(apiReportProblems(BB, content, { 'bb-thing:Thing.get': 'always exists' }), []);
		assert.equal(apiReportProblems(BB, content, { 'bb-other:Thing.get': 'always exists' }).length, 1);
	});

	it('reports an exception whose get now answers null or is gone', () => {
		const exceptions = { 'bb-thing:Thing.get': 'always exists' };
		for (const content of [report('get(): Promise<T | null>;'), report('put(value: T): Promise<void>;')]) {
			const problems = apiReportProblems(BB, content, exceptions);
			assert.equal(problems.length, 1);
			assert.match(problems[0], /GET_EXCEPTIONS entry 'bb-thing:Thing\.get' is stale/);
			assert.match(problems[0], /Delete the entry from scripts\/api-report-rules\.ts/);
		}
	});

	it('reports an exception whose package has no report', () => {
		const exceptions = { 'bb-thing:Thing.get': 'always exists', 'bb-gone:Gone.get': 'always exists' };
		const problems = exceptionsWithoutReport([BB, 'packages/core/API.md'], exceptions);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /'bb-gone:Gone\.get' is stale — packages\/bb-gone\/API\.md does not exist/);
	});

	it('ignores packages that are not Building Blocks', () => {
		assert.deepEqual(apiReportProblems('packages/core/API.md', report('get(): Promise<T>;'), {}), []);
	});
});

describe('no AWS SDK types in a Building Block surface', () => {
	it('reports @aws-sdk and @smithy imports, with the module and the fix', () => {
		const content = [
			"import type { Scope } from '@aws-cdk-blocks/core';",
			"import type { AttributeValue } from '@aws-sdk/client-dynamodb';",
			"import { Logger } from '@smithy/types';",
			'export type Raw = import("@aws-sdk/client-s3").GetObjectCommandOutput;',
		].join('\n');
		const problems = apiReportProblems(BB, content, {});
		assert.equal(problems.length, 3);
		assert.match(problems[0], /^packages\/bb-thing\/API\.md:2: public surface imports from '@aws-sdk\/client-dynamodb'/);
		assert.match(problems[0], /packages\/bb-thing\/src\/types\.ts/);
		assert.match(problems[1], /:3: .*'@smithy\/types'/);
		assert.match(problems[2], /:4: .*'@aws-sdk\/client-s3'/);
	});

	it('ignores packages that are not Building Blocks', () => {
		assert.deepEqual(apiReportProblems('packages/core/API.md', "import { Logger } from '@smithy/types';\n", {}), []);
	});
});

describe('no local imports', () => {
	it('reports a local import in any package', () => {
		const problems = apiReportProblems('packages/core/API.md', "import { Hidden } from './hidden.js';\n", {});
		assert.equal(problems.length, 1);
		assert.match(problems[0], /^packages\/core\/API\.md:1: forbidden local import/);
		assert.match(problems[0], /Export that type from the package entry point/);
	});

	it('accepts package imports', () => {
		assert.deepEqual(apiReportProblems(BB, "import { Scope } from '@aws-cdk-blocks/core';\n", {}), []);
	});
});

describe('apiReportWarnings', () => {
	it('reports ae-forgotten-export', () => {
		const warnings = apiReportWarnings(BB, '// Warning: (ae-forgotten-export) The symbol "X" needs to be exported');
		assert.deepEqual(warnings, ['Found warning token [ae-forgotten-export] in packages/bb-thing/API.md']);
		assert.deepEqual(apiReportWarnings(BB, report()), []);
	});
});
