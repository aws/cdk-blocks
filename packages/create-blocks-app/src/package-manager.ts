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
 * The package manager of a project, from the folders that decide it, nearest first: the app's own
 * folder, then the workspace roots that list the app. In each, the `packageManager` field wins over a
 * lockfile or `pnpm-workspace.yaml`. Other ancestors are not read, so a stray lockfile in a parent
 * folder does not decide it. With no signal, the manager that ran this CLI (`pnpm dlx`, `yarn dlx`,
 * `bunx`, `npx`) is used, then npm.
 */
export async function detectPackageManager(
  dirs: readonly string[],
  userAgent: string | undefined = process.env.npm_config_user_agent,
): Promise<PackageManager> {
  for (const dir of dirs) {
    const pkg = await readFile(join(dir, 'package.json'), 'utf-8').then((text) => JSON.parse(text), () => undefined);
    const declared = fromPackageManagerField(pkg?.packageManager);
    if (declared) return declared;
    for (const [file, pm] of LOCKFILES) {
      if (await exists(join(dir, file))) return pm;
    }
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
 * The top-level `packages` key of a `pnpm-workspace.yaml`: a block list (`list`), absent (`missing`,
 * a settings-only file), or in a form this CLI does not read or edit (`unsupported`: an inline
 * `[a, b]` list, an anchor, a quoted key).
 */
export type PnpmPackages = { kind: 'list'; entries: string[] } | { kind: 'missing' } | { kind: 'unsupported' };

const PACKAGES_BLOCK = /^packages\s*:\s*(#.*)?$/;

export function readPnpmPackages(yaml: string): PnpmPackages {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => PACKAGES_BLOCK.test(line));
  if (start === -1) {
    return lines.some((line) => /^["']?packages["']?\s*:/.test(line)) ? { kind: 'unsupported' } : { kind: 'missing' };
  }
  const entries: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const item = /^\s+-\s+(?:'([^']*)'|"([^"]*)"|([^#\s][^#]*?))\s*(?:#.*)?$/.exec(line);
    if (!item) break;
    entries.push(item[1] ?? item[2] ?? item[3]);
  }
  return { kind: 'list', entries };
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

/** The nearest `pnpm-workspace.yaml` from `dir` up, which is the one pnpm reads for an install in `dir`. */
export async function nearestPnpmWorkspaceFile(dir: string): Promise<{ root: string; yaml: string } | undefined> {
  for (let root = dir; ; root = dirname(root)) {
    const yaml = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf-8').catch(() => undefined);
    if (yaml !== undefined) return { root, yaml };
    if (dirname(root) === root) return undefined;
  }
}

/** What {@link ensurePnpmWorkspaceMember} does to a `pnpm-workspace.yaml` (`undefined` when there is none). */
export type PnpmWorkspaceEdit = 'create' | 'add' | 'add-packages' | 'already-member' | 'unsupported';

export function planPnpmWorkspaceEdit(yaml: string | undefined, member: string): PnpmWorkspaceEdit {
  if (yaml === undefined) return 'create';
  const packages = readPnpmPackages(yaml);
  if (packages.kind === 'unsupported') return 'unsupported';
  if (packages.kind === 'missing') return 'add-packages';
  return isPnpmWorkspaceMember(packages.entries, member) ? 'already-member' : 'add';
}

/**
 * Makes `member` (a folder relative to `root`) a pnpm workspace package: creates `pnpm-workspace.yaml`,
 * appends a `packages` list to a settings-only file, or adds the folder to the existing list. Writes
 * nothing for `already-member` or `unsupported`; callers check {@link planPnpmWorkspaceEdit} first.
 */
export async function ensurePnpmWorkspaceMember(root: string, member: string): Promise<PnpmWorkspaceEdit> {
  const file = join(root, 'pnpm-workspace.yaml');
  const current = await readFile(file, 'utf-8').catch(() => undefined);
  const edit = planPnpmWorkspaceEdit(current, member);
  const item = `- '${member}'`;
  if (edit === 'create') await writeFile(file, `packages:\n  ${item}\n`);
  if (current === undefined || (edit !== 'add' && edit !== 'add-packages')) return edit;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  if (edit === 'add-packages') {
    const separator = current === '' || current.endsWith('\n') ? '' : eol;
    await writeFile(file, `${current}${separator}packages:${eol}  ${item}${eol}`);
    return edit;
  }
  const lines = current.split(/\r?\n/);
  const start = lines.findIndex((line) => PACKAGES_BLOCK.test(line));
  let last = start;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s+-\s+/.test(lines[i])) last = i;
    else if (!/^\s*(#.*)?$/.test(lines[i])) break;
  }
  const indent = last === start ? '  ' : /^(\s*)-/.exec(lines[last])?.[1] ?? '  ';
  lines.splice(last + 1, 0, `${indent}${item}`);
  await writeFile(file, lines.join(eol));
  return edit;
}
