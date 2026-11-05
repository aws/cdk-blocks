// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declaredCoreRange, syncCoreRange } from './core-range.js';

function app(pkg: object, raw?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'core-range-'));
  writeFileSync(join(dir, 'package.json'), raw ?? JSON.stringify(pkg, null, 2) + '\n');
  return dir;
}
function installBlocks(dir: string, coreRange: string) {
  const d = join(dir, 'node_modules', 'aws-cdk-blocks');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'aws-cdk-blocks', dependencies: { '@aws-cdk-blocks/core': coreRange } }));
}

describe('root @aws-cdk-blocks/core from the installed aws-cdk-blocks', () => {
  it('adds the range blocks declares, keeping the file format', () => {
    const dir = app({}, '{\n    "name": "x",\n    "dependencies": {\n        "aws-cdk-blocks": "*"\n    }\n}\n');
    try {
      installBlocks(dir, '^0.9.0');
      assert.deepStrictEqual(syncCoreRange(dir), { status: 'added', range: '^0.9.0' });
      const out = readFileSync(join(dir, 'package.json'), 'utf-8');
      assert.match(out, /\n {8}"@aws-cdk-blocks\/core": "\^0\.9\.0"\n/);
      assert.ok(out.endsWith('}\n'));
      assert.deepStrictEqual(syncCoreRange(dir), { status: 'unchanged', range: '^0.9.0' });
      installBlocks(dir, '^0.10.0');
      assert.deepStrictEqual(syncCoreRange(dir), { status: 'updated', range: '^0.10.0' }, 'follows a blocks upgrade');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the lockfile, skips local file: deps, and reports when it cannot tell', () => {
    const dir = app({ dependencies: { 'aws-cdk-blocks': '*' } });
    try {
      assert.strictEqual(declaredCoreRange(dir), undefined);
      assert.deepStrictEqual(syncCoreRange(dir), { status: 'unknown' });
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
        packages: { 'node_modules/aws-cdk-blocks': { dependencies: { '@aws-cdk-blocks/core': '^0.7.0' } } },
      }));
      assert.strictEqual(declaredCoreRange(dir), '^0.7.0');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@aws-cdk-blocks/core': 'file:../core' } }));
      assert.deepStrictEqual(syncCoreRange(dir), { status: 'local' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
