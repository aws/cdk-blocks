// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { decodeMetadataValue, encodeMetadataValue } from './metadata.js';

describe('metadata header encoding', () => {
	test('printable US-ASCII is sent as is', () => {
		for (const value of ['', 'plain', 'a\tb c=?~']) {
			assert.strictEqual(encodeMetadataValue(value), value);
			assert.strictEqual(decodeMetadataValue(value), value);
		}
	});

	test('other text becomes one ASCII encoded word and decodes to the same text', () => {
		assert.strictEqual(encodeMetadataValue('é'), '=?UTF-8?B?w6k=?=');
		for (const value of ['é', '日本', ' café ', '\u{1F600}', '\uFEFFx', '日本 語 '.repeat(60)]) {
			const header = encodeMetadataValue(value);
			assert.match(header, /^=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=$/);
			assert.strictEqual(decodeMetadataValue(header), value);
		}
	});

	test('decodes quoted words and several words, also when a character is split between them', () => {
		assert.strictEqual(decodeMetadataValue('=?utf-8?q?caf=C3=A9_x?='), 'café x');
		assert.strictEqual(decodeMetadataValue('=?UTF-8?B?w6k=?= =?UTF-8?B?w6k=?='), 'éé');
		assert.strictEqual(decodeMetadataValue('=?UTF-8?B?ww==?= =?UTF-8?B?qQ==?='), 'é');
	});

	test('leaves everything else unchanged', () => {
		for (const header of ['x =?UTF-8?B?w6k=?=', '=?ISO-8859-1?B?6Q==?=', '=?UTF-8?B?/w==?=', '=?UTF-8?B?w6k=']) {
			assert.strictEqual(decodeMetadataValue(header), header);
		}
	});
});
