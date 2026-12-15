// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Keep the app to ONE copy of @aws-cdk-blocks/core.
 *
 * Some trees (for example create-next-app's `@types/node ^20` at the root,
 * which the overlay keeps) make npm nest a copy of core under every
 * @aws-cdk-blocks/* package instead of hoisting one. Core keeps module-level
 * registries, so the copies do not see each other. A root dependency on the
 * same core range that aws-cdk-blocks declares makes npm hoist a single copy.
 *
 * The range is read from what was actually installed, so it follows each
 * release of aws-cdk-blocks without a hand-kept pin.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringifyLike } from './jsonc.js';

export const BLOCKS_PACKAGE = 'aws-cdk-blocks';
export const CORE_PACKAGE = '@aws-cdk-blocks/core';

/** The core range the installed aws-cdk-blocks declares: node_modules first, then the lockfile. */
export function declaredCoreRange(root: string): string | undefined {
  const pkgPath = join(root, 'node_modules', ...BLOCKS_PACKAGE.split('/'), 'package.json');
  if (existsSync(pkgPath)) {
    const range = JSON.parse(readFileSync(pkgPath, 'utf-8')).dependencies?.[CORE_PACKAGE];
    if (typeof range === 'string') return range;
  }
  const lockPath = join(root, 'package-lock.json');
  if (existsSync(lockPath)) {
    const range = JSON.parse(readFileSync(lockPath, 'utf-8')).packages?.[`node_modules/${BLOCKS_PACKAGE}`]?.dependencies?.[CORE_PACKAGE];
    if (typeof range === 'string') return range;
  }
  return undefined;
}

export type CoreSync =
  | { status: 'added' | 'updated'; range: string }
  | { status: 'unchanged'; range: string }
  | { status: 'local' }
  | { status: 'unknown' };

/**
 * Write the declared core range as a root dependency. Returns what it did;
 * `added`/`updated` mean the caller must run `npm install` again.
 */
export function syncCoreRange(root: string): CoreSync {
  const pkgPath = join(root, 'package.json');
  const src = readFileSync(pkgPath, 'utf-8');
  const pkg = JSON.parse(src);
  const current: string | undefined = pkg.dependencies?.[CORE_PACKAGE];
  if (current?.startsWith('file:')) return { status: 'local' };
  const range = declaredCoreRange(root);
  if (!range) return { status: 'unknown' };
  if (current === range) return { status: 'unchanged', range };
  pkg.dependencies = { ...pkg.dependencies, [CORE_PACKAGE]: range };
  writeFileSync(pkgPath, stringifyLike(src, pkg));
  return { status: current ? 'updated' : 'added', range };
}
