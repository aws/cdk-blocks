// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { readFile, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { minimatch } from 'minimatch';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

const KNOWN: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];

const LOCKFILES: readonly [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['pnpm-workspace.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function fromName(name: unknown): PackageManager | undefined {
  return typeof name === 'string' ? KNOWN.find((pm) => pm === name) : undefined;
}

/** The manager a `packageManager` field such as `pnpm@9.1.0+sha512.abc` names. */
export function fromPackageManagerField(field: unknown): PackageManager | undefined {
  return typeof field === 'string' ? fromName(field.split('@')[0]) : undefined;
}

/** The manager that launched this process, from `npm_config_user_agent` (`pnpm/9.1.0 npm/? node/v22 ...`). */
export function fromUserAgent(userAgent: string | undefined): PackageManager | undefined {
  return fromName(userAgent?.split(' ')[0]?.split('/')[0]);
}

/**
 * The package manager of the project at `dir`. The project's own signals win, nearest folder first
 * (the `packageManager` field, then a lockfile or `pnpm-workspace.yaml`), walking up to the filesystem
 * root because a workspace's lockfile lives at its root. With none, the manager that ran this CLI
 * (`pnpm dlx`, `yarn dlx`, `bunx`, `npx`) is used, then npm.
 */
export async function detectPackageManager(
  dir: string,
  userAgent: string | undefined = process.env.npm_config_user_agent,
): Promise<PackageManager> {
  for (let current = dir; ; current = dirname(current)) {
    const pkg = await readFile(join(current, 'package.json'), 'utf-8').then((text) => JSON.parse(text), () => undefined);
    const declared = fromPackageManagerField(pkg?.packageManager);
    if (declared) return declared;
    for (const [file, pm] of LOCKFILES) {
      if (await exists(join(current, file))) return pm;
    }
    if (dirname(current) === current) break;
  }
  return fromUserAgent(userAgent) ?? 'npm';
}

/** The command that installs a project's dependencies. */
export function installCommand(pm: PackageManager): string {
  return `${pm} install`;
}

/** The command that runs a package.json script. */
export function runCommand(pm: PackageManager, script: string): string {
  return pm === 'yarn' ? `yarn ${script}` : `${pm} run ${script}`;
}

/**
 * The entries of the top-level `packages:` block list of a `pnpm-workspace.yaml`, or `undefined`
 * when the file has no such block list (an inline `[a, b]` list, an anchor, or no `packages` key).
 */
export function readPnpmPackages(yaml: string): string[] | undefined {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:\s*(#.*)?$/.test(line));
  if (start === -1) return undefined;
  const entries: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const item = /^\s*-\s+(?:'([^']*)'|"([^"]*)"|([^#\s][^#]*?))\s*(?:#.*)?$/.exec(line);
    if (!item) break;
    entries.push(item[1] ?? item[2] ?? item[3]);
  }
  return entries;
}

/** Whether `member` (relative to the workspace root, `/` separators) is covered by the `packages` globs, with `!` exclusions. */
export function isPnpmWorkspaceMember(packages: string[], member: string): boolean {
  let included = false;
  for (const entry of packages) {
    const negated = entry.startsWith('!');
    const pattern = (negated ? entry.slice(1) : entry).replace(/^\.\//, '').replace(/\/+$/, '');
    if (minimatch(member, pattern, { dot: true })) included = !negated;
  }
  return included;
}

export type PnpmWorkspaceUpdate = 'created' | 'added' | 'already-member' | 'manual';

/**
 * Makes `member` (a folder relative to `root`) a pnpm workspace package. Creates `pnpm-workspace.yaml`
 * when `root` has none, appends the folder to its `packages:` list when it is not covered, and
 * returns `manual` without writing when the file's shape is one this function does not edit.
 */
export async function ensurePnpmWorkspaceMember(root: string, member: string): Promise<PnpmWorkspaceUpdate> {
  const file = join(root, 'pnpm-workspace.yaml');
  const current = await readFile(file, 'utf-8').catch(() => undefined);
  if (current === undefined) {
    await writeFile(file, `packages:\n  - '${member}'\n`);
    return 'created';
  }
  const packages = readPnpmPackages(current);
  if (!packages) return 'manual';
  if (isPnpmWorkspaceMember(packages, member)) return 'already-member';
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const lines = current.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:\s*(#.*)?$/.test(line));
  let last = start;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*-\s+/.test(lines[i])) last = i;
    else if (!/^\s*(#.*)?$/.test(lines[i])) break;
  }
  const indent = /^(\s*)-/.exec(lines[last])?.[1] ?? '  ';
  lines.splice(last + 1, 0, `${indent}- '${member}'`);
  await writeFile(file, lines.join(eol));
  return 'added';
}
