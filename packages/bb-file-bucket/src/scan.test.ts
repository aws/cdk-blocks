// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for scan() correctness — ensures user files are never silently
 * excluded by internal sidecar/version-directory filtering.
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { rmSync, existsSync, readdirSync } from 'node:fs';
import { Scope } from '@aws-cdk-blocks/core';
import { FileBucket } from './index.mock.js';

const scope = new Scope('scn');

beforeEach(() => {
	const dir = '.cdk-blocks/local/data';
	try {
		if (existsSync(dir)) {
			for (const entry of readdirSync(dir)) {
				if (entry.startsWith('scn-')) {
					rmSync(`${dir}/${entry}`, { recursive: true, force: true });
				}
			}
		}
	} catch {}
});

describe('scan: S3 UTF-8 key order', () => {
	test('lists nested, ASCII and supplementary Unicode keys in byte order', async () => {
		const bucket = new FileBucket(scope, 'scan-order');
		const keys = ['a/b/deep', 'a/\u{10000}', 'a-c', 'a/b-0', 'a/\uE000', 'a.0', 'A-root', '!root', 'a/0'];
		for (const key of keys) await bucket.put(key, 'data');

		const files: string[] = [];
		for await (const file of bucket.scan()) files.push(file.path);

		assert.deepStrictEqual(files, ['!root', 'A-root', 'a-c', 'a.0', 'a/0', 'a/b-0', 'a/b/deep', 'a/\uE000', 'a/\u{10000}']);
	});

	test('orders a filtered versioned scan and omits deleted keys', async () => {
		const bucket = new FileBucket(scope, 'scan-order-versioned', { versioned: true });
		await bucket.put('a/b', 'nested');
		await bucket.put('a-c', 'flat');
		await bucket.put('a.0', 'dot');
		await bucket.put('a/removed', 'deleted');
		await bucket.put('b-excluded', 'outside prefix');
		await bucket.delete('a/removed');

		const files: Array<{ path: string; size: number }> = [];
		for await (const file of bucket.scan({ prefix: 'a' })) {
			assert.ok(file.lastModified instanceof Date);
			files.push({ path: file.path, size: file.size });
		}

		assert.deepStrictEqual(files, [
			{ path: 'a-c', size: 4 },
			{ path: 'a.0', size: 3 },
			{ path: 'a/b', size: 6 },
		]);
	});
});

// ── Filenames containing internal marker substrings ─────────────────────────

describe('scan: user files with __versions__ in name', () => {
	test('file named "my__versions__backup.txt" is listed', async () => {
		const bucket = new FileBucket(scope, 'scan-v1');
		await bucket.put('my__versions__backup.txt', 'data');
		await bucket.put('normal.txt', 'data');

		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);

		assert.ok(
			files.includes('my__versions__backup.txt'),
			`scan() should include user file with __versions__ in name. Got: ${JSON.stringify(files)}`,
		);
	});

	test('file in directory containing __versions__ is listed', async () => {
		const bucket = new FileBucket(scope, 'scan-v2');
		await bucket.put('logs/__versions__report/data.csv', 'csv');

		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);

		assert.ok(
			files.includes('logs/__versions__report/data.csv'),
			`scan() should include file in __versions__-named directory. Got: ${JSON.stringify(files)}`,
		);
	});

	test('internal version directories are still excluded', async () => {
		const bucket = new FileBucket(scope, 'scan-v4', { versioned: true });
		await bucket.put('doc.txt', 'v1');
		await bucket.put('doc.txt', 'v2');

		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);

		assert.deepStrictEqual(files, ['doc.txt']);
	});
});

describe('scan: user files with .__meta__.json in name', () => {
	test('file named "data.__meta__.json" is listed', async () => {
		const bucket = new FileBucket(scope, 'scan-m1');
		await bucket.put('data.__meta__.json', '{"user": "file"}');
		await bucket.put('normal.txt', 'data');

		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);

		assert.ok(
			files.includes('data.__meta__.json'),
			`scan() should include user file named "data.__meta__.json". Got: ${JSON.stringify(files)}`,
		);
	});

	test('actual sidecar metadata files are excluded', async () => {
		const bucket = new FileBucket(scope, 'scan-m4');
		await bucket.put('report.pdf', 'pdf', { contentType: 'application/pdf' });

		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);

		// Only the real file, not its sidecar
		assert.deepStrictEqual(files, ['report.pdf']);
	});

	test('user file and its own sidecar coexist correctly', async () => {
		// A user file named "data.__meta__.json" is stored verbatim under the
		// content root; its metadata lives in the segregated meta root, so there
		// is no collision and scan() lists exactly the user file.
		const bucket = new FileBucket(scope, 'scan-m5');
		await bucket.put('data.__meta__.json', 'user content', { contentType: 'application/json' });

		const file = await bucket.get('data.__meta__.json');
		assert.ok(file);
		assert.strictEqual(file.body.toString(), 'user content');
		assert.strictEqual(file.contentType, 'application/json');

		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);

		assert.deepStrictEqual(files, ['data.__meta__.json']);
	});
});

describe('scan: segregated on-disk layout', () => {
	test('content, meta, and versions live under separate roots', async () => {
		const bucket = new FileBucket(scope, 'scan-layout', { versioned: true });
		await bucket.put('docs/report.pdf', 'pdf', { contentType: 'application/pdf' });

		const base = `.cdk-blocks/local/data/scn-scan-layout`;
		// User content is byte-identical under content/
		assert.ok(existsSync(`${base}/content/docs/report.pdf`), 'content/ should hold the file body');
		// Metadata is segregated under meta/
		assert.ok(existsSync(`${base}/meta/docs/report.pdf.json`), 'meta/ should hold the sidecar');
		// Versions are segregated under versions/{key}/
		assert.ok(existsSync(`${base}/versions/docs/report.pdf/v1`), 'versions/ should hold version bodies');

		// scan() only ever sees the content root — exactly one user file.
		const files: string[] = [];
		for await (const f of bucket.scan()) files.push(f.path);
		assert.deepStrictEqual(files, ['docs/report.pdf']);
	});
});


