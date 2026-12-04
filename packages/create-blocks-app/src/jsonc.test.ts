// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { blankComments, parseJsonc, stringifyLike } from './jsonc.js';

describe('jsonc', () => {
  it('blanks comments but not comment-like text inside strings, keeping offsets', () => {
    const src = '{"a": "x // y /* z */", // c\n /* d\n e */ "b": 1}';
    const out = blankComments(src);
    assert.strictEqual(out.length, src.length);
    assert.ok(out.includes('"x // y /* z */"'));
    assert.ok(!out.includes('// c') && !out.includes('d\n e'));
    assert.deepStrictEqual(JSON.parse(out), { a: 'x // y /* z */', b: 1 });
  });

  it('parses trailing commas and reports string spans in the original text', () => {
    const src = '{\n  "k": [ "v\\"q", ],\n}\n';
    const { value, strings } = parseJsonc(src);
    assert.deepStrictEqual(value, { k: ['v"q'] });
    assert.strictEqual(src.slice(strings[0].start, strings[0].end), '"v\\"q"');
    assert.deepStrictEqual(strings[0].path, ['k', '0']);
  });

  it('keeps indent and trailing newline when re-serializing', () => {
    assert.strictEqual(stringifyLike('{\n    "a": 1\n}\n', { a: 2 }), '{\n    "a": 2\n}\n');
    assert.strictEqual(stringifyLike('{\n\t"a": 1\n}', { a: 2 }), '{\n\t"a": 2\n}');
    assert.strictEqual(stringifyLike('{}', { a: 2 }), '{\n  "a": 2\n}');
  });
});
