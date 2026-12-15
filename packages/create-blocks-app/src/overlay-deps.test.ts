// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncCoreRange } from './core-range.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting');
const templatePkg = JSON.parse(readFileSync(join(TEMPLATE, 'package.json'), 'utf-8'));

describe('external hosting overlay: one @aws-cdk-blocks/core', () => {
  it('the template pins no @aws-cdk-blocks/* range by hand (core is derived after install)', () => {
    assert.strictEqual(templatePkg.dependencies, undefined);
  });

  // Resolves a real lockfile against the public registry. Opt in with
  // BLOCKS_NETWORK_TESTS=1 so offline runs stay green.
  const network = process.env.BLOCKS_NETWORK_TESTS === '1';
  const skip = !network && 'set BLOCKS_NETWORK_TESTS=1';

  /** A create-next-app shaped app with the overlay's deps (blocks '*', as the CLI writes it). */
  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'platform-deps-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'lock-fixture',
      version: '0.1.0',
      private: true,
      workspaces: ['cdk-blocks'],
      dependencies: { next: '16.4.3', react: '19.3.0', 'react-dom': '19.3.0', 'aws-cdk-blocks': '*' },
      devDependencies: {
        '@types/react': '^19',
        '@types/react-dom': '^19',
        eslint: '^9',
        'eslint-config-next': '16.4.3',
        ...templatePkg.devDependencies,
      },
    }, null, 2) + '\n');
    mkdirSync(join(dir, 'cdk-blocks'));
    cpSync(join(TEMPLATE, 'cdk-blocks', 'package.json'), join(dir, 'cdk-blocks', 'package.json'));
    return dir;
  }
  function lock(dir: string): Record<string, any> {
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.npmjs.org'], { cwd: dir, stdio: 'pipe', timeout: 180_000 });
    return JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf-8')).packages;
  }
  const coreCopies = (l: Record<string, any>) => Object.keys(l).filter((k) => k.endsWith('node_modules/@aws-cdk-blocks/core'));

  it('control: blocks alone nests core; the derived root dep resolves to a single copy', { skip }, () => {
    const dir = fixture();
    try {
      const before = coreCopies(lock(dir));
      assert.ok(!before.includes('node_modules/@aws-cdk-blocks/core') && before.length > 1, `got ${before.length} copies`);

      const sync = syncCoreRange(dir);
      assert.strictEqual(sync.status, 'added');
      const after = lock(dir);
      assert.deepStrictEqual(coreCopies(after), ['node_modules/@aws-cdk-blocks/core']);
      assert.strictEqual(
        after['node_modules/aws-cdk-blocks'].dependencies['@aws-cdk-blocks/core'],
        (sync as { range: string }).range,
        'the root core range is the one aws-cdk-blocks declares',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
