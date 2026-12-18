#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { cp, mkdir, readFile, writeFile, rename, access, readdir, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join, dirname, basename, resolve, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync, type ExecSyncOptions } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
import { minimatch } from 'minimatch';
import { trackCommand } from './telemetry.js';
import {
  detectPackageManager,
  ensurePnpmWorkspaceMember,
  installCommand,
  isPnpmWorkspaceMember,
  nearestPnpmWorkspaceFile,
  planPnpmWorkspaceEdit,
  readPnpmPackages,
  runCommand,
  type PackageManager,
} from './package-manager.js';
import { BLOCKS_PACKAGE, CORE_PACKAGE, syncCoreRange } from './core-range.js';
import { JsoncError, parseJsonc, stringifyLike } from './jsonc.js';
import {
  GreenfieldError,
  checkAppName,
  checkTargetDir,
  createNextApp,
  printGreenfieldNextSteps,
  writePlatformConfig,
} from './greenfield.js';
import { OVERLAY_TEMPLATE, PLATFORM_BACKEND_KEY, PLATFORM_BUILD_OUTPUT_DIR, PLATFORM_CONFIG_FILES, PLATFORM_HOST, PLATFORM_NAME, PLATFORM_REGIONS, printPlatformDeploy, withExistingApp } from './hosting-platform.js';
import { resolveAwsRegion } from './aws-region.js';

/**
 * The AWS Region the app goes in: the AWS CLI's (AWS_REGION,
 * AWS_DEFAULT_REGION, then the profile's), recorded in cdk.json so every
 * deploy reaches the same stack and Amplify app. Exits before anything is
 * written when none is set.
 */
async function resolvePlatformRegion(): Promise<string> {
  let resolved: { region: string; source: string } | undefined;
  try {
    resolved = resolveAwsRegion();
  } catch (err) {
    console.error(`  ✗ ${(err as Error).message} Nothing was written.`);
    process.exit(1);
  }
  if (!resolved) {
    console.error(`  ✗ No AWS Region is set for the AWS CLI, and the ${PLATFORM_NAME} app and its backend are created in that Region.`);
    console.error('    Set one with `aws configure set region <region>` (or AWS_REGION), then re-run. Nothing was written.');
    process.exit(1);
  }
  if (!(PLATFORM_REGIONS as readonly string[]).includes(resolved.region)) {
    console.log(`  ⚠️  ${resolved.region} (from ${resolved.source}) is not one of the Regions ${PLATFORM_NAME} lists (${PLATFORM_REGIONS.join(', ')}). Continuing.`);
  }
  return resolved.region;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The `stackId` written to `.cdk-blocks/config.json`: `name` reduced to letters, digits and hyphens, cut to
 * 16 characters, plus a 6-character random suffix. A name that starts with a character other than a
 * letter, or with "aws" in any letter case, gets the prefix `app-`.
 */
export function generateStackId(name: string): string {
  const sanitized = name
    .replace(/[^A-Za-z0-9-]/g, '-')
    .replace(/^[^A-Za-z]+/, 'app-')
    // AWS Resource Groups refuses a group name that starts with "aws" in any letter case, and the
    // stack's two groups are named after the stack, so such an id would fail the deploy.
    .replace(/^aws/i, 'app-$&')
    .replace(/-+/g, '-')
    .replace(/-$/, '')
    .slice(0, 16)
    .replace(/-$/, '') || 'blocks-app';
  return `${sanitized}-${randomBytes(4).toString('hex').slice(0, 6)}`;
}

/** The umbrella publishes unscoped, so a scope test alone would not recognise it. */
export const UMBRELLA_PKG = 'aws-cdk-blocks';
const SCOPE = '@aws-cdk-blocks/';

/** Whether `name` is one of this monorepo's published packages. */
export const isBlocksPackage = (name: string): boolean => name.startsWith(SCOPE) || name === UMBRELLA_PKG;

/**
 * The `packages/<dir>` directory holding `name`. The unscoped umbrella lives in `blocks`.
 * Only meaningful for a name {@link isBlocksPackage} accepts: anything else is returned
 * unchanged or truncated, so test first.
 */
export const blocksPackageDir = (name: string): string =>
  name === UMBRELLA_PKG ? 'blocks' : name.slice(SCOPE.length);

// npm `file:` installs a single package without resolving its nested
// `@aws-cdk-blocks/*` deps from the monorepo — it expects them to be
// hoisted, which only happens inside the workspace. For out-of-monorepo
// scaffolds we have to spell every sibling out as its own `file:` dep.
async function collectNestedBlocksDeps(parentDir: string, seedPkgNames: string[]): Promise<Set<string>> {
  const monorepoPkgs = new Set<string>();
  for (const entry of await readdir(parentDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const pkg = JSON.parse(await readFile(join(parentDir, entry.name, 'package.json'), 'utf-8'));
      if (typeof pkg.name === 'string' && isBlocksPackage(pkg.name)) {
        monorepoPkgs.add(pkg.name);
      }
    } catch {
      // Not a package — skip.
    }
  }

  const collected = new Set<string>();
  const queue: string[] = [...seedPkgNames];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (collected.has(name) || !monorepoPkgs.has(name)) continue;
    collected.add(name);
    const pkgName = blocksPackageDir(name);
    try {
      const sub = JSON.parse(await readFile(join(parentDir, pkgName, 'package.json'), 'utf-8'));
      for (const dep of Object.keys(sub.dependencies ?? {})) {
        if (isBlocksPackage(dep)) queue.push(dep);
      }
    } catch {
      // Missing / unparseable — skip.
    }
  }
  return collected;
}

// --- @aws-cdk-blocks/* version stamping ----------------------------------------
//
// Templates (and the add-to-existing paths below) write `*` for every
// `@aws-cdk-blocks/*` package as a placeholder. Inside the monorepo the placeholder
// becomes a `file:` path to the sibling package. From the published CLI it
// becomes the caret range listed in create-blocks-app's own devDependencies,
// which `changeset version` moves to each new release line. A scaffolded app
// therefore starts on the line this CLI release was tested against, takes later
// releases on that line on reinstall, and never moves to a new (pre-1.0:
// breaking) line until its owner edits the range. The CLI and
// `aws-cdk-blocks` form a changesets `fixed` group (.changeset/config.json),
// so every blocks release, including one forced by a new line of a package
// blocks depends on, also publishes the CLI with the moved ranges.

/**
 * Reads the range to stamp for each `@aws-cdk-blocks/*` package from
 * create-blocks-app's own manifest. The packages the CLI writes into a
 * scaffolded app are listed there as devDependencies (never installed by
 * customers), so `changeset version` keeps each range on the package's
 * current release line.
 *
 * @param cliPkg - create-blocks-app's parsed package.json.
 * @returns Package name to range, e.g. `{ 'aws-cdk-blocks': '^0.9.0' }`.
 * @throws When no `@aws-cdk-blocks/*` devDependency is listed, or one is `*` or
 *   empty. Either is a packaging bug, so the CLI fails before it writes
 *   anything.
 *
 * @example
 * resolveStampedVersions({ devDependencies: { 'aws-cdk-blocks': '^0.9.0' } });
 * // -> { 'aws-cdk-blocks': '^0.9.0' }
 */
export function resolveStampedVersions(cliPkg: { devDependencies?: Record<string, string> }): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const [name, range] of Object.entries(cliPkg.devDependencies ?? {})) {
    if (!isBlocksPackage(name)) continue;
    if (typeof range !== 'string' || range === '' || range === '*') {
      throw new Error(
        `Internal error: create-blocks-app lists ${name} with the range "${range}", which pins nothing. ` +
        'This is a bug, please report it at https://github.com/aws/cdk-blocks/issues',
      );
    }
    versions[name] = range;
  }
  if (Object.keys(versions).length === 0) {
    throw new Error(
      `Internal error: create-blocks-app lists no ${UMBRELLA_PKG} or @aws-cdk-blocks/* devDependencies, so it cannot pin the versions it scaffolds. ` +
      'This is a bug, please report it at https://github.com/aws/cdk-blocks/issues',
    );
  }
  return versions;
}

/**
 * Replaces each `*` placeholder for an `@aws-cdk-blocks/*` package in `deps` with
 * its range from `versions`, in place. Concrete ranges, `file:` paths and
 * non-`@aws-cdk-blocks` entries are left as they are.
 *
 * @param deps - A dependency map to stamp (may be undefined).
 * @param versions - The ranges from {@link resolveStampedVersions}.
 * @throws When a placeholder names a package `versions` has no range for (a
 *   template wrote a package create-blocks-app does not list).
 */
export function stampBlocksVersions(deps: Record<string, string> | undefined, versions: Record<string, string>): void {
  if (!deps) return;
  for (const [name, range] of Object.entries(deps)) {
    if (!isBlocksPackage(name) || range !== '*') continue;
    const stamp = versions[name];
    if (!stamp) {
      throw new Error(
        `Internal error: create-blocks-app has no version to pin ${name} to. ` +
        'This is a bug, please report it at https://github.com/aws/cdk-blocks/issues',
      );
    }
    deps[name] = stamp;
  }
}

/** The stamp ranges from the installed create-blocks-app's own package.json. */
async function loadStampedVersions(): Promise<Record<string, string>> {
  return resolveStampedVersions(JSON.parse(await readFile(join(__dirname, '../package.json'), 'utf-8')));
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

// The CLI runs from the monorepo when a sibling `core` package sits next to it.
const MONOREPO_PACKAGES_DIR = join(__dirname, '../..');

async function isLocalMonorepo(): Promise<boolean> {
  return exists(join(MONOREPO_PACKAGES_DIR, 'core', 'package.json'));
}

/**
 * Ask `message` as a yes/no question, reading the answer from stdin. A piped answer
 * (`echo y | …`) works as at a terminal. When stdin ends before an answer arrives
 * (CI, a script, an agent, `</dev/null`), nobody can answer it: exit with status 1 and
 * name `--yes`, rather than read the end of input as "no" and exit 0 as if the project
 * had been changed.
 */
async function confirm(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    rl.on('close', () => {
      if (answered) return;
      console.error(`\n✗ Can't ask "${message}": stdin ended before an answer. Nothing was changed.`);
      console.error('  Re-run with --yes (or -y) to proceed without the prompt.');
      process.exit(1);
    });
    rl.question(`${message} (y/N) `, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
}

// Directory entries that do not block fresh scaffolding: common VCS, editor,
// and OS metadata that a scaffold neither reads nor writes, plus INSTRUCTIONS.md
// (a common seed file). Deliberately excludes anything the template itself
// writes (e.g. README.md, .gitignore) and directory entries that can hold user
// content, so a real user file blocks scaffolding rather than being overwritten.
// Matched by exact name; *.iml is matched by the pattern below.
export const SAFE_TO_SCAFFOLD_ENTRIES = new Set([
  '.claude', '.cursor', '.DS_Store', '.git', '.gitattributes',
  '.gitlab-ci.yml', '.hg', '.hgcheck', '.hgignore', '.idea',
  '.npmignore', '.travis.yml', '.vscode', '.zed', 'LICENSE',
  'Thumbs.db', 'mkdocs.yml', 'npm-debug.log', 'yarn-debug.log',
  'yarn-error.log', 'yarnrc.yml', 'INSTRUCTIONS.md',
]);
export const SAFE_TO_SCAFFOLD_PATTERN = /\.iml$/; // IntelliJ IDEA project files

/** Returns the entries in `dir` that would block a fresh scaffold (i.e. not in the allowlist). Empty array => safe to scaffold. */
async function conflictingEntries(dir: string): Promise<string[]> {
  if (!(await exists(dir))) return [];
  const entries = await readdir(dir);
  return entries.filter((e) => !SAFE_TO_SCAFFOLD_ENTRIES.has(e) && !SAFE_TO_SCAFFOLD_PATTERN.test(e));
}

async function isEmptyDir(dir: string): Promise<boolean> {
  return (await conflictingEntries(dir)).length === 0;
}

async function isAmplifyGen2Project(dir: string): Promise<boolean> {
  return exists(join(dir, 'amplify', 'backend.ts'));
}

// ─── platform ──────────────────────────────────────────────────────────
// Platform strings (config file names, CLI, region, domain) live in
// ./hosting-platform.ts; detection and the printed help read them there.
const PLATFORM_MARKER_FILE = PLATFORM_CONFIG_FILES[0];

async function findPlatformMarker(dir: string): Promise<string | undefined> {
  for (const marker of PLATFORM_CONFIG_FILES) {
    if (await exists(join(dir, marker))) return marker;
  }
  return undefined;
}

async function isPlatformProject(dir: string): Promise<boolean> {
  return (await findPlatformMarker(dir)) !== undefined;
}

/**
 * True when the project looks like a Next.js app: `next` in dependencies or
 * devDependencies, or a next.config.* file at the root. The platform overlay is
 * Next.js-specific (it wraps next.config and spawns `next dev`), so other
 * frameworks fall back to the generic integration.
 */
async function isNextJsProject(dir: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));
    if (pkg.dependencies?.next || pkg.devDependencies?.next) return true;
  } catch {
    // No / unreadable package.json: fall through to config file check.
  }
  for (const config of ['next.config.ts', 'next.config.mjs', 'next.config.js', 'next.config.mts']) {
    if (await exists(join(dir, config))) return true;
  }
  return false;
}

/**
 * Whether the folder `member` (relative to the workspace root, with `/` separators) is one of
 * the root's npm `workspaces`, decided the way npm's `@npmcli/map-workspaces` does. Each entry
 * is a minimatch glob (`apps/*`, `{apps,packages}/*`, `packages/**`, `./web`); one with an odd
 * number of leading `!` excludes the folders it matches, unless an entry after it lists them again.
 */
function isWorkspaceMember(workspaces: string[], member: string): boolean {
  // npm finds the folders with `glob`, which matches case-insensitively on macOS and Windows.
  const nocase = process.platform === 'darwin' || process.platform === 'win32';
  let patterns: string[] = [];
  let excluded: string[] = [];
  for (const entry of workspaces) {
    const bangs = /^!*/.exec(entry)![0].length;
    const pattern = entry.slice(bangs).replace(/^\.?\/+/, '');
    if (bangs % 2 === 1) {
      excluded.push(pattern);
    } else {
      // An entry drops every exclusion before it that matches the entry itself: in ['packages/**',
      // '!packages/b/**', 'packages/b/a'], all of packages/b is a workspace again.
      excluded = excluded.filter((negated) => !minimatch(pattern, negated));
      patterns.push(pattern);
    }
  }
  patterns = patterns.filter((pattern) => !excluded.some((negated) => minimatch(pattern, negated)));
  // npm's glob skips node_modules and the excluded folders, matched with `dot` on.
  const ignoreOptions = { dot: true, nocase };
  const ignored = ['**/node_modules/**', ...excluded].some(
    (pattern) => minimatch(member, pattern, ignoreOptions) || minimatch(`${member}/`, pattern, ignoreOptions),
  );
  // npm globs each entry with a trailing `/` so that it matches folders only: `apps/*/` as well as `apps/*`.
  return !ignored && patterns.some((pattern) => minimatch(`${member}/`, pattern.replace(/\\/g, '/').replace(/([^/])$/, '$1/'), { nocase }));
}

/**
 * The npm workspace root that `appDir` is a workspace of, from {@link packageJsonWorkspaceRoot}
 * (npm's own lookup: the nearest ancestor `package.json` whose `workspaces` include the app).
 * `undefined` when the app is not a workspace of any root, so it installs on its own.
 *
 * npm installs a workspace's dependencies at that root and does not nest workspaces, so it
 * ignores the app's own `"workspaces": ["cdk-blocks"]`: `cdk-blocks` is linked only when the
 * root lists the app's `cdk-blocks/` folder too, and only by an install at the root. When the
 * root does not list it, this refuses (exit 1) before anything is written, with the entry to add.
 */
function enclosingWorkspaceRoot(appDir: string, found: PackageJsonWorkspace | undefined): string | undefined {
  if (!found) return undefined;
  const { root, patterns, member } = found;
  if (isWorkspaceMember(patterns, `${member}/cdk-blocks`)) return root;
  console.error(`Error: ${appDir} is a workspace of the npm workspace root ${root}.`);
  console.error('npm installs its dependencies at that root and does not read the app\'s own');
  console.error('"workspaces": ["cdk-blocks"], so the app\'s cdk-blocks/ package would never be linked.');
  console.error('');
  console.error(`Add the app's cdk-blocks/ folder to "workspaces" in ${join(root, 'package.json')}:`);
  console.error(`  "workspaces": [${[...patterns.map((p) => JSON.stringify(p)), JSON.stringify(`${member}/cdk-blocks`)].join(', ')}]`);
  console.error('then run this command again; it installs at that root. Nothing was written.');
  process.exit(1);
}

interface PackageJsonWorkspace {
  root: string;
  patterns: string[];
  /** The app's folder relative to `root`, with `/` separators. */
  member: string;
}

/** The nearest ancestor `package.json` whose `workspaces` include the app, as npm, Yarn and Bun read them. */
async function packageJsonWorkspaceRoot(appDir: string): Promise<PackageJsonWorkspace | undefined> {
  for (let root = dirname(appDir); ; root = dirname(root)) {
    const pkg = await readFile(join(root, 'package.json'), 'utf-8').then((text) => JSON.parse(text), () => undefined);
    const workspaces: unknown = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages;
    if (Array.isArray(workspaces)) {
      const patterns = workspaces.filter((p): p is string => typeof p === 'string');
      const member = posixRelative(root, appDir);
      if (isWorkspaceMember(patterns, member)) return { root, patterns, member };
    }
    if (dirname(root) === root) return undefined;
  }
}

function posixRelative(from: string, to: string): string {
  return relative(from, to).split(sep).join('/');
}

/** Whether a `pnpm-workspace.yaml` in `root` has the app as one of its projects. */
function pnpmFileListsApp(file: { root: string; yaml: string }, appDir: string): boolean {
  const packages = readPnpmPackages(file.yaml);
  return packages.kind === 'list' && isPnpmWorkspaceMember(packages.entries, posixRelative(file.root, appDir));
}

/** Refuses (exit 1) before anything is written: pnpm reads `file` for the app, and this CLI does not edit its `packages`. */
function refusePnpmWorkspace(file: string, entries: string[]): never {
  console.error(`Error: pnpm reads ${file} for this app, and its "packages" are in a form this CLI does not edit.`);
  console.error('pnpm links the app\'s cdk-blocks/ package only when that file lists it.');
  console.error('');
  console.error(`Make sure its "packages" list includes ${entries.map((e) => JSON.stringify(e)).join(' and ')},`);
  console.error('then run this command again. Nothing was written.');
  process.exit(1);
}

/**
 * Where pnpm installs the app, and the folder its `pnpm-workspace.yaml` must list. pnpm reads the
 * nearest `pnpm-workspace.yaml` from the app up. When that file has the app as a project, the install
 * runs at its root; otherwise (a settings-only file, or one listing other projects) the app gets its
 * own file, which pnpm then reads first. Refuses (exit 1) before anything is written when the file
 * it would edit has a `packages` entry this CLI cannot read.
 */
function pnpmWorkspaceTarget(appDir: string, nearest: { root: string; yaml: string } | undefined): { root: string; member: string } {
  if (nearest && nearest.root !== appDir) {
    const rel = posixRelative(nearest.root, appDir);
    const file = join(nearest.root, 'pnpm-workspace.yaml');
    if (readPnpmPackages(nearest.yaml).kind === 'unsupported') refusePnpmWorkspace(file, [rel, `${rel}/cdk-blocks`]);
    if (pnpmFileListsApp(nearest, appDir)) {
      if (planPnpmWorkspaceEdit(nearest.yaml, `${rel}/cdk-blocks`) === 'unsupported') refusePnpmWorkspace(file, [`${rel}/cdk-blocks`]);
      return { root: nearest.root, member: `${rel}/cdk-blocks` };
    }
    return { root: appDir, member: 'cdk-blocks' };
  }
  if (nearest && planPnpmWorkspaceEdit(nearest.yaml, 'cdk-blocks') === 'unsupported') {
    refusePnpmWorkspace(join(appDir, 'pnpm-workspace.yaml'), ['cdk-blocks']);
  }
  return { root: appDir, member: 'cdk-blocks' };
}

/** How the app installs: its package manager, and the folder the install runs in. */
interface InstallTarget {
  packageManager: PackageManager;
  /** The app's folder, or the workspace root that lists it: workspaces link only from there. */
  root: string;
  /** pnpm only: the app's `cdk-blocks/` folder relative to `root`, which `pnpm-workspace.yaml` there lists. */
  pnpmMember?: string;
}

/**
 * The app's {@link InstallTarget}, decided before anything is written. The package manager comes from
 * the app's folder and the workspace roots that list it (nearest first). npm and the other
 * `package.json#workspaces` managers refuse (exit 1) when an enclosing root does not list the app's
 * `cdk-blocks/` folder; pnpm refuses when the `pnpm-workspace.yaml` it would edit has a form this CLI
 * does not edit.
 */
async function resolveInstallTarget(appDir: string): Promise<InstallTarget> {
  const packageJsonRoot = await packageJsonWorkspaceRoot(appDir);
  const nearestPnpm = await nearestPnpmWorkspaceFile(appDir);
  const pnpmRoot = nearestPnpm && nearestPnpm.root !== appDir && pnpmFileListsApp(nearestPnpm, appDir) ? nearestPnpm.root : undefined;
  const roots = [pnpmRoot, packageJsonRoot?.root]
    .filter((root): root is string => root !== undefined)
    .sort((a, b) => b.length - a.length);
  const packageManager = await detectPackageManager([appDir, ...roots]);
  if (packageManager === 'pnpm') {
    const { root, member } = pnpmWorkspaceTarget(appDir, nearestPnpm);
    return { packageManager, root, pnpmMember: member };
  }
  return { packageManager, root: enclosingWorkspaceRoot(appDir, packageJsonRoot) ?? appDir };
}

/**
 * The app's dependency on its `cdk-blocks/` workspace package, for pnpm: pnpm links a workspace
 * package into the app's `node_modules` only when the app depends on it, which the frontend's
 * `import ... from 'cdk-blocks'` needs. npm, Yarn Classic and Bun link every workspace at the root.
 */
function pnpmWorkspaceDependency(packageManager: PackageManager): Record<string, string> {
  return packageManager === 'pnpm' ? { 'cdk-blocks': 'workspace:*' } : {};
}

/** The `MODIFY` lines of the change summary for the files that make `cdk-blocks/` a workspace package. */
function printPackageJsonChanges(appDir: string, install: InstallTarget): void {
  if (!install.pnpmMember) {
    console.log('  MODIFY  package.json          (adds workspace, deps, scripts)');
    return;
  }
  const file = install.root === appDir ? 'pnpm-workspace.yaml' : join(install.root, 'pnpm-workspace.yaml');
  console.log('  MODIFY  package.json          (adds deps, scripts)');
  console.log(`  MODIFY  ${file.padEnd(20)}  (lists ${install.pnpmMember}; created if missing)`);
}

/** Lists the app's `cdk-blocks/` folder in the pnpm workspace file, which pnpm reads instead of `package.json#workspaces`. */
async function linkPnpmWorkspace(appDir: string, install: InstallTarget): Promise<void> {
  if (!install.pnpmMember) return;
  const edit = await ensurePnpmWorkspaceMember(install.root, install.pnpmMember);
  const file = install.root === appDir ? 'pnpm-workspace.yaml' : join(install.root, 'pnpm-workspace.yaml');
  if (edit === 'create') console.log(`  ✓ Created ${file} (lists ${install.pnpmMember})`);
  if (edit === 'add' || edit === 'add-packages') console.log(`  ✓ Modified ${file} (+${install.pnpmMember})`);
}

/**
 * Installs the app's dependencies with its package manager, at its workspace root when it has one,
 * since workspaces link only there. Each command is a constant string: it runs through a shell so
 * the `.cmd` shims on Windows start, and no value reaches that shell.
 */
function installDependencies({ packageManager, root }: InstallTarget): void {
  console.log(`\nInstalling dependencies with ${packageManager} in ${root}...`);
  const options: ExecSyncOptions = { cwd: root, stdio: 'inherit' };
  switch (packageManager) {
    case 'pnpm': execSync('pnpm install', options); break;
    case 'yarn': execSync('yarn install', options); break;
    case 'bun': execSync('bun install', options); break;
    case 'npm': execSync('npm install', options); break;
  }
}

/**
 * Stops the Amplify path, before anything is written, for an app inside an npm
 * workspace (a parent package.json with "workspaces"). Amplify installs the site
 * with `npm ci` in the uploaded site directory, which needs the site's own
 * package-lock.json, and npm keeps a workspace's lockfile at its root.
 * ManagedHosting refuses the same at synth.
 */
async function refuseWorkspaceForPlatform(appDir: string): Promise<void> {
  for (let root = dirname(resolve(appDir)); ; root = dirname(root)) {
    const pkg = await readFile(join(root, 'package.json'), 'utf-8').then((text) => JSON.parse(text), () => undefined);
    const workspaces: unknown = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages;
    const member = relative(root, resolve(appDir)).split(sep).join('/');
    if (Array.isArray(workspaces) && isWorkspaceMember(workspaces.filter((p): p is string => typeof p === 'string'), member)) {
      console.error(`Error: ${resolve(appDir)} is a workspace of the npm workspace root ${root}.`);
      console.error(`${PLATFORM_NAME} installs the site with npm ci in the site's own directory, which needs its own`);
      console.error('package-lock.json, and npm keeps a workspace\'s lockfile at the workspace root.');
      console.error('Create the app outside the workspace. Nothing was written.');
      process.exit(1);
    }
    if (dirname(root) === root) break;
  }
  // The same for a pnpm workspace that lists the app (its lockfile is at that root too).
  const nearestPnpm = await nearestPnpmWorkspaceFile(appDir);
  if (nearestPnpm && nearestPnpm.root !== resolve(appDir) && pnpmFileListsApp(nearestPnpm, resolve(appDir))) {
    console.error(`Error: ${resolve(appDir)} is a project of the pnpm workspace ${join(nearestPnpm.root, 'pnpm-workspace.yaml')}.`);
    console.error(`${PLATFORM_NAME} installs the site with npm ci in the site's own directory, which needs its own`);
    console.error('package-lock.json. Create the app outside the workspace. Nothing was written.');
    process.exit(1);
  }
}

/**
 * Copies shared resources (maintained once in `resources/`) into the scaffolded project.
 * `AGENTS.md` is written for the default template, so it is rewritten to the app's
 * dev port (`package.json#blocks.dev.port`) and, for a backend-only app, to say there
 * is no frontend.
 */
async function copySharedResources(targetDir: string): Promise<void> {
  const resourcesDir = join(__dirname, '../resources');
  const pkg = JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf-8'));
  const guide = await readFile(join(resourcesDir, 'AGENTS.md'), 'utf-8');
  await writeFile(join(targetDir, 'AGENTS.md'), tailorAgentsGuide(guide, pkg.blocks?.dev));
}

/** Rewrites the shared `AGENTS.md` for an app's `blocks.dev` settings. */
function tailorAgentsGuide(guide: string, dev: { port?: unknown; frontend?: unknown } | undefined): string {
  const port = typeof dev?.port === 'number' ? dev.port : 3000;
  let out = guide.replaceAll('http://localhost:3000/', `http://localhost:${port}/`);
  if (dev?.frontend === false) {
    out = out.replace(
      '1. Make changes to backend (`cdk-blocks/index.ts`) or frontend (`src/`)',
      '1. Make changes to the backend (`cdk-blocks/index.ts`). This app has no frontend (`"blocks.dev.frontend": false`): its clients call the API',
    );
  }
  return out;
}

// ─── Shared workspace helper ─────────────────────────────────────────────────

/**
 * Secret and key-material patterns every CDK Blocks app git-ignores. The templates
 * ship them in their `gitignore`; adding CDK Blocks to an existing project appends
 * any that are missing, whatever the caller passes. Keep in step with the
 * template gitignores — `templates-security-defaults.test.ts` checks both.
 */
const SECRET_GITIGNORE_ENTRIES = ['.env', '.env.*', '*.pem', '*.key', '*.p8', '*.p12', 'credentials', '.aws/'];

/**
 * What {@link SECRET_GITIGNORE_ENTRIES} would catch but apps commit: the example
 * env file and a `credentials/` code directory. Git applies the last matching
 * line, so these always follow the patterns they carve out of. An existing
 * project only gets one when none of its own lines could already ignore that
 * name (see {@link mayIgnore}): placed after such a line, it would un-ignore it.
 */
const SECRET_GITIGNORE_EXCEPTIONS = ['!.env.example', '!credentials/'];

/**
 * Whether a `.gitignore` pattern could match a file or directory called `name`.
 * Compares the pattern's last path segment with `name`, treating `*`, `?` and
 * `[…]` as matching anything between its literal start and end. It errs towards
 * yes: a wrong yes only leaves out an exception, so the name stays ignored.
 */
function mayIgnore(pattern: string, name: string): boolean {
  const segment = pattern.replace(/\/+$/, '').split('/').pop() ?? '';
  const first = segment.search(/[*?[]/);
  if (first === -1) return segment === name;
  const last = Math.max(segment.lastIndexOf('*'), segment.lastIndexOf('?'), segment.lastIndexOf(']'));
  return name.startsWith(segment.slice(0, first)) && name.endsWith(segment.slice(last + 1));
}

/**
 * How the `.gitignore` lines treat a directory called `name` at the project
 * root: `'ignored'`, `'unignored'` (a negated line reverses the match, an
 * explicit choice to keep it), or `undefined` when no line matches.
 *
 * Git applies the last matching line per path, and can't re-include a file
 * whose parent directory is excluded. So the directory itself (`name`, `name/`,
 * a bare `*`) and its contents (`name/*`, `name/**`) are tracked apart:
 * `!name/*` re-includes the contents after `name/*`, but changes nothing after
 * `name`, which excludes the directory.
 *
 * Only literal forms count: those above, with an optional leading `/` or
 * double-star segment. Unlike {@link mayIgnore}, this check is biased towards
 * no match, so the caller adds the line: a wrong match leaves `name`
 * unignored, while a duplicate line is harmless. So globs and character
 * classes (`[!n]ode_modules`, `n*s`) do not count, nor does a line with
 * leading whitespace or a trailing tab, which git reads as part of the pattern,
 * nor a negation that reverses no earlier match. Pass the raw lines; a pattern
 * for a path below the root (`packages/site/node_modules`) does not count
 * either.
 */
function rootDirectoryIgnoreState(lines: string[], name: string): 'ignored' | 'unignored' | undefined {
  let directory: 'ignored' | 'unignored' | undefined;
  let contents: 'ignored' | 'unignored' | undefined;
  for (const raw of lines) {
    // Git strips trailing spaces (unless escaped), but not tabs or leading spaces.
    // A loop rather than / +$/, which backtracks quadratically on a long run of spaces.
    let end = raw.length;
    while (end > 0 && raw[end - 1] === ' ') end--;
    const line = raw.slice(0, end);
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const path = (negated ? line.slice(1) : line).replace(/^(\*\*\/|\/)/, '');
    if (path === name || path === `${name}/`) {
      directory = negated ? 'unignored' : 'ignored';
    } else if (path === `${name}/*` || path === `${name}/**`) {
      if (!negated) contents = 'ignored';
      // Re-including the contents works only while the directory itself isn't excluded.
      else if (contents === 'ignored' && directory !== 'ignored') contents = 'unignored';
    } else if (path === '*' || path === '*/') {
      // `!*` or `!*/` (an allow-list re-including directories) is no choice about `name`.
      directory = negated ? undefined : 'ignored';
      if (negated) contents = undefined;
    }
  }
  if (directory === 'ignored' || contents === 'ignored') return 'ignored';
  if (directory === 'unignored' || contents === 'unignored') return 'unignored';
  return undefined;
}

/**
 * Adds the cdk-blocks workspace to an existing project's package.json.
 * Shared between `integrateWithExistingProject()` and `integrateWithAmplify()`.
 *
 * Handles:
 * - Adding "cdk-blocks" to workspaces (array or Yarn Classic object format)
 * - Adding devDependencies and dependencies
 * - Adding scripts to package.json
 * - Adding CDK Blocks task settings (`package.json#blocks`) when the project has none
 * - Patching .gitignore: the caller's entries plus {@link SECRET_GITIGNORE_ENTRIES},
 *   and `node_modules` when no existing line ignores or un-ignores it (these steps add dependencies)
 * - Monorepo detection and file: path rewriting
 * - Stamping `*` placeholders for `@aws-cdk-blocks/*` deps with the CLI's ranges
 *   (published CLI only; a range the project already lists in `dependencies`
 *   is kept)
 * - Listing the folder in `pnpm-workspace.yaml` instead, for a pnpm project
 * - Running the project's package manager install (npm, pnpm, Yarn or Bun)
 */
async function addBlocksWorkspace(targetDir: string, options: {
  devDeps: Record<string, string>;
  deps: Record<string, string>;
  scripts: Record<string, string>;
  /** `package.json#blocks`, read by CDK Blocks tasks (for example `{ dev: { port: 3001 } }`). */
  blocksConfig?: Record<string, unknown>;
  gitignoreEntries: string[];
  skipInstall?: boolean;
  /** How the project installs, from {@link resolveInstallTarget}. */
  install: InstallTarget;
}): Promise<Record<string, string>> {
  const { scripts, blocksConfig, gitignoreEntries, skipInstall, install } = options;
  const { packageManager } = install;
  const deps = { ...options.deps, ...pnpmWorkspaceDependency(packageManager) };
  const devDeps = { ...options.devDeps };

  // From the published CLI, resolve `@aws-cdk-blocks/*` placeholders before any
  // file is touched, so a packaging bug fails without a half-written project.
  const localMonorepo = await isLocalMonorepo();
  if (!localMonorepo) {
    const versions = await loadStampedVersions();
    stampBlocksVersions(deps, versions);
    stampBlocksVersions(devDeps, versions);
  }

  // Modify package.json
  const pkgPath = join(targetDir, 'package.json');
  const pkgSrc = await readFile(pkgPath, 'utf-8');
  const pkg = JSON.parse(pkgSrc);

  // Add workspaces — handle Yarn Classic object format.
  // Note: converting { packages: [...], nohoist: [...] } to a bare array drops sibling keys
  // like nohoist. Acceptable trade-off for our target audience (npm/Yarn Modern).
  // pnpm reads `pnpm-workspace.yaml` instead, which is completed before the install below.
  if (packageManager !== 'pnpm') {
    if (!pkg.workspaces) pkg.workspaces = [];
    if (!Array.isArray(pkg.workspaces)) pkg.workspaces = pkg.workspaces?.packages || [];
    if (!pkg.workspaces.includes('cdk-blocks')) {
      pkg.workspaces.push('cdk-blocks');
    }
  }

  // Add dependencies
  if (!pkg.dependencies) pkg.dependencies = {};
  // The `aws-cdk-blocks` range the project already declares, when it is not the one this CLI writes.
  // A devDependencies range wins, as it does in npm's resolution of the root. From the monorepo the
  // dependency becomes a `file:` path below, so there is nothing to report.
  const wantedBlocks = deps['aws-cdk-blocks'];
  const declaredBlocks: unknown = { ...pkg.dependencies, ...pkg.devDependencies }['aws-cdk-blocks'];
  const keptBlocks =
    !localMonorepo && wantedBlocks && typeof declaredBlocks === 'string' && declaredBlocks !== wantedBlocks
      ? declaredBlocks
      : undefined;
  for (const [dep, ver] of Object.entries(deps)) {
    if (!pkg.dependencies[dep]) pkg.dependencies[dep] = ver;
  }

  // Add devDependencies
  if (!pkg.devDependencies) pkg.devDependencies = {};
  for (const [dep, ver] of Object.entries(devDeps)) {
    if (!pkg.devDependencies[dep]) pkg.devDependencies[dep] = ver;
  }

  // Monorepo detection for local dev
  if (localMonorepo) {
    const parentDir = MONOREPO_PACKAGES_DIR;
    const seed = Object.keys(pkg.dependencies ?? {}).filter((d: string) =>
      isBlocksPackage(d),
    );
    const allBlocksDeps = await collectNestedBlocksDeps(parentDir, seed);
    for (const dep of allBlocksDeps) {
      const pkgName = blocksPackageDir(dep);
      pkg.dependencies[dep] = `file:${parentDir}/${pkgName}`;
    }
  }

  const installedScripts: Record<string, string> = {};
  pkg.scripts ??= {};
  const hostScripts = pkg.scripts;
  for (const [name, cmd] of Object.entries(scripts)) {
    const fallback = name.startsWith('blocks:') ? name : `blocks:${name}`;
    let actual = name;
    // Preserve host scripts and avoid triggering unrelated npm lifecycle hooks.
    for (let suffix = actual === fallback ? 2 : 1;
      (Object.hasOwn(hostScripts, actual) && hostScripts[actual] !== cmd) ||
      Object.hasOwn(hostScripts, `pre${actual}`) || Object.hasOwn(hostScripts, `post${actual}`);
      suffix++) {
      actual = suffix === 1 ? fallback : `${fallback}:${suffix}`;
    }
    hostScripts[actual] = cmd;
    installedScripts[name] = actual;
  }

  // Add CDK Blocks task settings without overriding any the project already has.
  if (blocksConfig) {
    if (!pkg.blocks || typeof pkg.blocks !== 'object') pkg.blocks = {};
    for (const [key, value] of Object.entries(blocksConfig)) {
      if (pkg.blocks[key] === undefined) pkg.blocks[key] = value;
    }
  }

  await writeFile(pkgPath, stringifyLike(pkgSrc, pkg));
  console.log('  ✓ Modified package.json');
  if (keptBlocks) {
    console.log(`  ⚠ package.json already depends on aws-cdk-blocks@${keptBlocks}, and that range is kept.`);
    console.log(`    The added scripts are for aws-cdk-blocks@${wantedBlocks}: they call its cdk-blocks bin.`);
    console.log(`    If "${runCommand(packageManager, '<task>')}" does not find cdk-blocks, change the dependency to ${wantedBlocks} and install again.`);
  }

  // Modify .gitignore
  const gitignorePath = join(targetDir, '.gitignore');
  let gitignore = '';
  if (await exists(gitignorePath)) {
    gitignore = await readFile(gitignorePath, 'utf-8');
  }
  // Compare whole lines: a substring check takes an existing `.env.local` for `.env`.
  // Git applies the last matching line, so an entry is present only if the last
  // line naming it ignores it: `.env` followed by `!.env` leaves `.env` to add.
  const existing = gitignore.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const ignores = new Map<string, boolean>();
  for (const line of existing) {
    if (line.startsWith('!')) ignores.set(line.slice(1), false);
    else ignores.set(line, true);
  }
  const present = (entry: string) => ignores.get(entry) === true;
  const toAdd = gitignoreEntries.filter(entry => !present(entry));
  const secretsToAdd = SECRET_GITIGNORE_ENTRIES.filter(entry => !present(entry));
  const patterns = existing.filter(line => !line.startsWith('!'));
  const exceptions = SECRET_GITIGNORE_EXCEPTIONS.filter(exception => {
    const name = exception.slice(1).replace(/\/$/, '');
    return !patterns.some(pattern => mayIgnore(pattern, name));
  });
  // The dependencies added above make the next install create `node_modules`.
  // The templates ignore it in their `gitignore`; a project that has no line
  // for it (often one with no `.gitignore` at all) gets the same. A project
  // that un-ignores it (vendored dependencies) is left as it is.
  const nodeModulesState = rootDirectoryIgnoreState(gitignore.split(/\r?\n/), 'node_modules');
  if (nodeModulesState === 'unignored') {
    console.log('  ℹ Left node_modules as your .gitignore configures it (un-ignored)');
  }
  const dependencyLines = nodeModulesState === undefined ? ['node_modules'] : [];
  if (dependencyLines.length > 0 || toAdd.length > 0 || secretsToAdd.length > 0) {
    // Keep a CRLF file CRLF: appending LF-only lines would mix line endings.
    const eol = gitignore.includes('\r\n') ? '\r\n' : '\n';
    const secretLines = secretsToAdd.length > 0 ? [...secretsToAdd, ...exceptions] : [];
    if (dependencyLines.length > 0) gitignore += `${eol}# Dependencies${eol}${dependencyLines.join(eol)}${eol}`;
    if (toAdd.length > 0) gitignore += `${eol}# AWS CDK Blocks${eol}${toAdd.join(eol)}${eol}`;
    if (secretLines.length > 0) {
      gitignore += `${eol}# Secrets and key material — never commit${eol}${secretLines.join(eol)}${eol}`;
    }
    await writeFile(gitignorePath, gitignore);
    // These lines change what the project ignores (`.env.*` also covers
    // `.env.development` / `.env.production`), so list them.
    console.log(`  ✓ Modified .gitignore (+${[...dependencyLines, ...toAdd, ...secretLines].join(', ')})`);
  }

  // Install dependencies
  await linkPnpmWorkspace(targetDir, install);
  if (!skipInstall) installDependencies(install);
  return installedScripts;
}

/** Reuse the selected template's CDK Blocks tasks, not its frontend or lifecycle scripts. */
function templateTasks(scripts: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(scripts).filter(([name, command]) =>
    name !== 'prebuild' && command.startsWith('cdk-blocks '),
  ));
}

function printTaskNames(scripts: Record<string, string>): void {
  const renamed = Object.entries(scripts).filter(([name, actual]) => name !== actual);
  if (renamed.length === 0) return;
  console.log('\nCDK Blocks tasks renamed to preserve your existing scripts:');
  for (const [name, actual] of renamed) console.log(`  ${name} → ${actual}`);
}

/** These files are newly copied template sources, never host-authored files. */
async function tailorTaskExamples(dir: string, scripts: Record<string, string>, files: string[]): Promise<void> {
  if (!Object.entries(scripts).some(([name, actual]) => name !== actual)) return;
  for (const file of files) {
    const path = join(dir, file);
    const original = await readFile(path, 'utf-8');
    const updated = original.replace(/(npm run (?:-s )?)([\w:-]+)/g, (match, prefix, name) =>
      Object.hasOwn(scripts, name) ? `${prefix}${scripts[name]}` : match);
    if (updated !== original) await writeFile(path, updated);
  }
}

// ─── Template discovery ─────────────────────────────────────────────────────
//
// Templates are the ONLY source of truth for the template list. Each template
// under `templates/<name>/` ships a `package.json` with:
//   {
//     "blocksTemplate": "<name>",
//     "blocksTemplateDescription": "One-line description shown in --help"
//   }
//
// Adding a new template = drop a folder with a package.json containing those
// two fields. The CLI's --help, validation, and error messages all pick it up
// automatically — no other code changes required.
//
// An optional `blocksTemplateOverlayOnly: true` marks a template as an overlay
// that's auto-selected when the CLI detects a matching existing project (e.g.
// `amplify`) rather than a scaffoldable fresh-app starter; `createFreshProject`
// rejects it up front. A folder whose package.json can't be read is still shown
// in --help (flagged) but excluded from `--template` validation.
//
// Display order below is preserved from the previous hardcoded list so that
// `--help` reads in the intended progression (default → bare → richer variants
// → framework variants → overlays → demos). New templates default to
// alphabetical after known ones. Update this array to reorder.

type TemplateInfo = {
  name: string;
  description: string;
  valid: boolean;
  overlayOnly: boolean;
};

const TEMPLATE_DISPLAY_ORDER = ['default', 'bare', 'react', 'backend', 'api-only', 'sql', 'nextjs', 'auth', 'auth-oidc', 'agent', 'cron', 'observability', 'amplify', OVERLAY_TEMPLATE, 'demo'];

// Former template names that still resolve to a template, so existing
// `--template <old name>` invocations (docs, scripts, CI) keep working after a
// rename. `--help` lists them separately from the template list.
//   auth-cognito → auth: there is one auth Building Block (`Auth`) now, so the
//   template is named for what it shows, not for a choice between auth blocks.
export const TEMPLATE_ALIASES: Readonly<Record<string, string>> = {
  'auth-cognito': 'auth',
};

/** Resolve a former template name to its current one, with a one-line note. */
function resolveTemplateAlias(templateName: string): string {
  const target = Object.hasOwn(TEMPLATE_ALIASES, templateName) ? TEMPLATE_ALIASES[templateName] : undefined;
  if (target === undefined) return templateName;
  console.log(`Note: the "${templateName}" template is now called "${target}"; using "${target}".`);
  return target;
}

let templateCatalogCache: TemplateInfo[] | null = null;

async function loadTemplateCatalog(): Promise<TemplateInfo[]> {
  if (templateCatalogCache) return templateCatalogCache;

  const templatesDir = join(__dirname, '../templates');
  const entries = await readdir(templatesDir, { withFileTypes: true });
  const discovered: TemplateInfo[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgPath = join(templatesDir, entry.name, 'package.json');
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf-8'));
      discovered.push({
        name: entry.name,
        description: typeof pkg.blocksTemplateDescription === 'string'
          ? pkg.blocksTemplateDescription
          : '(no description — add `blocksTemplateDescription` to this template\'s package.json)',
        valid: true,
        overlayOnly: pkg.blocksTemplateOverlayOnly === true,
      });
    } catch {
      // Template folder without a readable package.json — surface it so it's
      // discoverable, but flag that metadata is missing.
      discovered.push({
        name: entry.name,
        description: '(no package.json — template metadata missing)',
        valid: false,
        overlayOnly: false,
      });
    }
  }

  // Sort by TEMPLATE_DISPLAY_ORDER, then any unknown templates alphabetically.
  discovered.sort((a, b) => {
    const aIdx = TEMPLATE_DISPLAY_ORDER.indexOf(a.name);
    const bIdx = TEMPLATE_DISPLAY_ORDER.indexOf(b.name);
    if (aIdx === -1 && bIdx === -1) return a.name.localeCompare(b.name);
    if (aIdx === -1) return 1;
    if (bIdx === -1) return -1;
    return aIdx - bIdx;
  });

  templateCatalogCache = discovered;
  return discovered;
}

async function validateTemplateName(templateName: string): Promise<void> {
  const catalog = await loadTemplateCatalog();
  const names = catalog.filter(t => t.valid).map(t => t.name);
  if (!names.includes(templateName)) {
    console.error(`Error: Unknown template "${templateName}".`);
    console.error(`Available templates: ${names.join(', ')}`);
    process.exit(1);
  }
}

// ─── Fresh project creation ──────────────────────────────────────────────────

async function createFreshProject(targetDir: string, templateName: string, skipInstall = false) {
  await validateTemplateName(templateName);

  // Overlay templates (e.g. `amplify`, detected via `isAmplifyGen2Project()`)
  // are auto-selected when the CLI finds a matching existing project and are
  // flagged `blocksTemplateOverlayOnly` in their package.json. They ship only an
  // overlay snippet — not a full standalone project (no `src/`, no `index.html`,
  // no `gitignore`) — so a fresh scaffold would fail partway through the copy.
  // Reject up front. Keying off the catalog flag (not a hardcoded name) means a
  // new overlay template needs no change here — just the flag in its package.json.
  const overlayEntry = (await loadTemplateCatalog()).find(t => t.name === templateName);
  if (overlayEntry?.overlayOnly) {
    console.error(`Error: The \`${templateName}\` template is an overlay that's auto-selected`);
    console.error('when the CLI detects a compatible existing project. It cannot be');
    console.error('scaffolded as a fresh app.');
    console.error('');
    console.error('To scaffold a fresh AWS CDK Blocks app, choose a different template:');
    console.error('  npx @aws-cdk-blocks/create-blocks-app my-app --template default');
    console.error('');
    console.error('To integrate CDK Blocks into an existing project, run this from');
    console.error('the project root:');
    console.error('  npx @aws-cdk-blocks/create-blocks-app');
    process.exit(1);
  }

  const install = await resolveInstallTarget(targetDir);
  const { packageManager } = install;
  const runScript = (script: string) => runCommand(packageManager, script);

  // Read template package.json to get template name
  const templateDir = join(__dirname, '../templates', templateName);
  const templatePkgPath = join(templateDir, 'package.json');
  const templatePkg = JSON.parse(await readFile(templatePkgPath, 'utf-8'));
  
  let appName = basename(targetDir);
  if (appName === '.' || appName === '') {
    // resolve() ensures "." becomes the actual directory name (e.g., "my-app" instead of ".")
    appName = basename(resolve(targetDir));
  }
  // Sanitize appName for use as CDK construct ID / CloudFormation stack name.
  // CDK rejects names not matching /^[A-Za-z][A-Za-z0-9-]*$/ — it does NOT sanitize.
  appName = appName
    .replace(/[^A-Za-z0-9-]/g, '-')
    .replace(/^[^A-Za-z]+/, 'app-')
    .replace(/-+/g, '-')
    .replace(/-$/, '') || 'blocks-app';
  
  // From the published CLI, resolve the `@aws-cdk-blocks/*` ranges before anything
  // is written (see the version stamping section above). Stamping a copy of
  // the template's manifest here makes a placeholder with no range throw now,
  // not after the template has been copied.
  const localMonorepo = await isLocalMonorepo();
  const stampedVersions = localMonorepo ? null : await loadStampedVersions();
  if (stampedVersions) {
    stampBlocksVersions({ ...templatePkg.dependencies }, stampedVersions);
    stampBlocksVersions({ ...templatePkg.devDependencies }, stampedVersions);
  }

  console.log(`Creating AWS CDK Blocks app in ${targetDir}...`);

  // Copy template
  await mkdir(targetDir, { recursive: true });
  await cp(templateDir, targetDir, { recursive: true });

  // Overlay shared resources (AGENTS.md — maintained once, not per-template)
  await copySharedResources(targetDir);

  // Rename gitignore to .gitignore
  await rename(join(targetDir, 'gitignore'), join(targetDir, '.gitignore'));
  
  // Fix package.json
  const pkgPath = join(targetDir, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf-8'));
  
  // Set package name
  pkg.name = appName;

  // Record the template version that scaffolded this project
  pkg.blocksTemplateVersion = templatePkg.version;
  
  // When running from the local monorepo, rewrite @aws-cdk-blocks/* deps
  // to file: paths so they resolve to sibling packages. When running from
  // the published registry (via npx), the sibling packages won't exist on
  // disk, so the `*` placeholders are stamped with the caret ranges this CLI
  // release ships and resolve from the registry instead.
  if (localMonorepo) {
    const parentDir = MONOREPO_PACKAGES_DIR;
    const seed = Object.keys(pkg.dependencies ?? {}).filter((d) =>
      isBlocksPackage(d),
    );
    const allBlocksDeps = await collectNestedBlocksDeps(parentDir, seed);
    for (const dep of allBlocksDeps) {
      const pkgName = blocksPackageDir(dep);
      pkg.dependencies[dep] = `file:${parentDir}/${pkgName}`;
    }
  } else if (stampedVersions) {
    stampBlocksVersions(pkg.dependencies, stampedVersions);
    stampBlocksVersions(pkg.devDependencies, stampedVersions);
  }
  pkg.dependencies = { ...pkg.dependencies, ...pnpmWorkspaceDependency(packageManager) };
  
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
  
  // Generate .cdk-blocks/config.json with a unique stackId
  const stackId = generateStackId(appName);
  const blocksConfigDir = join(targetDir, '.cdk-blocks');
  await mkdir(blocksConfigDir, { recursive: true });
  await writeFile(join(blocksConfigDir, 'config.json'), JSON.stringify({ stackId }, null, 2));
  
  // The templates list `cdk-blocks` in `package.json#workspaces`, which pnpm does not read.
  await linkPnpmWorkspace(targetDir, install);
  if (!skipInstall) installDependencies(install);
  
  // The template's local dev port: 3001 for the backend-only templates.
  const devPort = templatePkg.blocks?.dev?.port ?? 3000;
  console.log('\n✓ CDK Blocks app created!');
  console.log(`\nNext steps:`);
  console.log(`  cd ${quoteForShell(targetDir)}`);
  if (skipInstall) {
    console.log(install.root !== targetDir ? `  (cd ${quoteForShell(install.root)} && ${installCommand(packageManager)})` : `  ${installCommand(packageManager)}`);
  }
  console.log(`  ${runScript('dev')}`);
  if (templatePkg.blocks?.dev?.frontend === false) {
    console.log(`\nThe API then listens on http://localhost:${devPort}/cdk-blocks/api (backend only; README.md has a curl example).`);
  } else {
    console.log(`\nThen open http://localhost:${devPort}`);
  }
  console.log(`\nRun \`${runScript('help')}\` to see available CDK Blocks tasks.`);
  console.log(`\nSee README.md for an overview and AGENTS.md for AI agent instructions.`);
}

/** `path` as one shell word that pastes into the user's shell: quoted when it has a space or another special character. */
function quoteForShell(path: string): string {
  if (/^[\w@%+=:,./\\-]+$/.test(path)) return path;
  // cmd.exe and PowerShell take a double-quoted path; POSIX shells take a single-quoted one.
  return process.platform === 'win32' ? `"${path}"` : `'${path.replaceAll("'", `'\\''`)}'`;
}

// ─── Amplify Gen 2 integration ──────────────────────────────────────────────

async function integrateWithAmplify(targetDir: string, skipConfirm = false, skipInstall = false) {
  const install = await resolveInstallTarget(targetDir);
  const { packageManager } = install;
  const runScript = (script: string) => runCommand(packageManager, script);
  console.log('\n🔍 Detected Amplify Gen 2 project (amplify/backend.ts found)\n');
  console.log('This will add AWS CDK Blocks to your existing Amplify project:');
  console.log('');
  console.log('  CREATE  cdk-blocks/           (CDK Blocks backend workspace)');
  console.log('  CREATE  amplify/blocks.ts     (wires CDK Blocks into Amplify backend)');
  console.log('  MODIFY  amplify/backend.ts    (adds import for blocks.ts)');
  printPackageJsonChanges(targetDir, install);
  console.log('  MODIFY  .gitignore            (adds CDK Blocks entries, node_modules if missing, and secret and key-material patterns)');
  console.log('  CREATE  amplify.yml           (or modify existing — adds CDK conditions)');
  console.log('');
  console.log('No changes will be committed. Review the diff before committing.');
  console.log('');

  const proceed = skipConfirm || await confirm('Proceed?');
  if (!proceed) {
    console.log('Aborted.');
    process.exit(0);
  }

  console.log('\n📦 Scaffolding CDK Blocks...\n');

  // 1. Copy cdk-blocks/ template. Its package.json declares its own
  // `@aws-cdk-blocks/*` placeholders, which the published CLI stamps too; they are
  // stamped in memory before the copy, so a placeholder with no range throws
  // before anything is written (see the version stamping section above).
  const templateDir = join(__dirname, '../templates/amplify');
  const awsBlocksSrc = join(templateDir, 'cdk-blocks');
  const awsBlocksDest = join(targetDir, 'cdk-blocks');
  const stampedVersions = (await isLocalMonorepo()) ? null : await loadStampedVersions();
  let workspacePkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null = null;
  if (stampedVersions) {
    workspacePkg = JSON.parse(await readFile(join(awsBlocksSrc, 'package.json'), 'utf-8'));
    // A package the project root already lists keeps the root's range here too,
    // so the workspace and the root resolve to one copy of it. Only packages the
    // CLI stamps are overridden (a missing stamp still fails here, before any
    // write), devDependencies win as they do in npm's resolution of the root,
    // and only semver ranges are copied: `*`, blanks, dist-tags and path or
    // protocol specs (`./x`, `file:`, `link:`, ...) get the CLI's stamp instead,
    // since a path would resolve from a different directory here.
    const rootPkg = JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf-8'));
    const rootRanges: Record<string, unknown> = { ...rootPkg.dependencies, ...rootPkg.devDependencies };
    const workspaceVersions = { ...stampedVersions };
    for (const [name, range] of Object.entries(rootRanges)) {
      if (name in stampedVersions && typeof range === 'string' && /^\s*(?:[\^~]\s*v?\d|[<>=]|v?\d)/.test(range)) {
        workspaceVersions[name] = range;
      }
    }
    stampBlocksVersions(workspacePkg?.dependencies, workspaceVersions);
    stampBlocksVersions(workspacePkg?.devDependencies, workspaceVersions);
  }
  await cp(awsBlocksSrc, awsBlocksDest, { recursive: true });
  if (workspacePkg) {
    await writeFile(join(awsBlocksDest, 'package.json'), `${JSON.stringify(workspacePkg, null, 2)}\n`);
  }
  const amplifyPkg = JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf-8'));
  await writeBackendTsconfig(awsBlocksDest, amplifyPkg);
  console.log('  ✓ Created cdk-blocks/');

  // 2. Copy amplify/blocks.ts
  const blocksTsSrc = join(templateDir, 'amplify-blocks.ts');
  const blocksTsDest = join(targetDir, 'amplify', 'blocks.ts');
  await cp(blocksTsSrc, blocksTsDest);
  console.log('  ✓ Created amplify/blocks.ts');

  // 3. Modify amplify/backend.ts — add CDK Blocks initialization at the end
  const backendTsPath = join(targetDir, 'amplify', 'backend.ts');
  let backendTs = await readFile(backendTsPath, 'utf-8');
  if (!backendTs.includes('./blocks')) {
    const blocksSnippet = `\n// CDK Blocks integration — adds Building Blocks to your Amplify backend\nimport { initBlocks } from './blocks.js';\nawait initBlocks(backend);\n`;
    let patched = false;

    if (!backendTs.includes('export const backend') && !backendTs.includes('export { backend }')) {
      if (backendTs.includes('const backend = defineBackend(')) {
        backendTs = backendTs.replace('const backend = defineBackend(', 'export const backend = defineBackend(');
        patched = true;
      } else if (backendTs.match(/defineBackend\s*\(/)) {
        backendTs = backendTs.replace(/defineBackend\s*\(/, 'export const backend = defineBackend(');
        patched = true;
      }
    } else {
      patched = true; // already exported
    }

    if (patched) {
      backendTs += blocksSnippet;
      await writeFile(backendTsPath, backendTs);
      console.log('  ✓ Modified amplify/backend.ts');
    } else {
      const manualSnippetPath = join(targetDir, 'amplify', 'blocks-manual-patch.txt');
      await writeFile(manualSnippetPath, [
        '// Could not auto-patch amplify/backend.ts.',
        '// Please add the following to the END of amplify/backend.ts:',
        '//',
        '// 1. Ensure `backend` is exported:',
        '//    export const backend = defineBackend({ ... });',
        '//',
        '// 2. Append these lines at the bottom:',
        blocksSnippet,
      ].join('\n'));
      console.log('  ⚠️  Could not auto-patch amplify/backend.ts');
      console.log('     See amplify/blocks-manual-patch.txt for instructions.');
    }
  }

  // 4. Add CDK Blocks workspace (package.json, .gitignore, deps, install)
  const standalone = JSON.parse(await readFile(join(__dirname, '../templates/default/package.json'), 'utf-8'));
  const clientScript = 'cross-env NODE_OPTIONS="--conditions=aws-runtime" tsx cdk-blocks/scripts/generate-client.ts';
  const scripts = await addBlocksWorkspace(targetDir, {
    // `*` is a placeholder: addBlocksWorkspace stamps it with the CLI's range.
    deps: { 'aws-cdk-blocks': '*' },
    devDeps: {
      'tsx': '^4.7.0',
      'esbuild': '^0.27.1',
      '@types/node': '^22.12.0',
      'cross-env': '^7.0.3',
    },
    scripts: {
      'sandbox': 'cross-env NODE_OPTIONS="--conditions=cdk" AMPLIFY_SANDBOX=true npx ampx sandbox',
      'sandbox:delete': 'cross-env NODE_OPTIONS="--conditions=cdk" npx ampx sandbox delete --yes',
      'blocks:dev': standalone.scripts.dev,
      'blocks:stop': standalone.scripts['dev:stop'],
      // Keep Cognito middleware and the API URL from amplify_outputs.json.
      'blocks:generate-client': clientScript,
      'generate-client': clientScript,
      ...Object.fromEntries(['docs', 'docs:search', 'docs:api', 'whoami', 'help', 'db', 'migrate']
        .map(name => [name, standalone.scripts[name]])),
    },
    // The CDK Blocks dev server runs backend-only on :3001; the Amplify app runs its own frontend,
    // so `"frontend": false` stops the dev task from detecting the app's vite or next.
    // `"generateClient": false` keeps the overlay's own cdk-blocks/client.js (the Cognito token
    // and the amplify_outputs.json API URL): the dev server would replace it with the generic one.
    blocksConfig: { dev: { port: 3001, frontend: false, generateClient: false } },
    gitignoreEntries: ['.cdk-blocks-sandbox', '.cdk-blocks/local/', '.bb-data/'],
    skipInstall,
    install,
  });
  await tailorTaskExamples(awsBlocksDest, scripts, ['scripts/generate-client.ts']);

  // 5. Handle amplify.yml
  await handleAmplifyYml(targetDir);

  console.log('\n✓ CDK Blocks integrated with your Amplify Gen 2 app!\n');
  console.log('Next steps:');
  console.log(`  ${runScript(scripts.sandbox)}  # Deploy Amplify + CDK Blocks to sandbox`);
  console.log(`  ${runScript(scripts['blocks:dev'])}  # Run CDK Blocks local dev server`);
  console.log(`  ${runScript(scripts['generate-client'])}  # Regenerate the Amplify-aware client`);
  console.log(`  ${runScript(scripts.help)}  # List CDK Blocks tasks`);
  printTaskNames(scripts);
  console.log('Your CDK Blocks API is available at the /api endpoint alongside your Amplify backend.');
  console.log('');
  printTypeScriptSteps(amplifyPkg);
  printMigrationInstructions(scripts.sandbox, standalone.scripts.sandbox);
}

function printMigrationInstructions(sandboxTask: string, standaloneSandboxScript: string) {
  console.log('─── Migration to CDK Blocks-native (optional) ────────────────────────');
  console.log('');
  console.log('To make your app "CDK Blocks-native with Amplify as a guest":');
  console.log('');
  console.log('1. Move CDK orchestration from amplify/backend.ts to cdk-blocks/index.cdk.ts');
  console.log('   - Use BlocksStack.create() instead of BlocksBackend.create()');
  console.log('   - Import Amplify resources into the CDK Blocks stack');
  console.log('');
  console.log(`2. Run the sandbox through CDK Blocks: replace the Amplify command in the \`${sandboxTask}\` script with:`);
  console.log(`   ${standaloneSandboxScript}`);
  console.log(`   Then use \`npm run ${sandboxTask}\`.`);
  console.log('   - CDK Blocks sandbox uses CDK directly (no Amplify CLI dependency)');
  console.log('');
  console.log('3. Update amplify.yml to use CDK deploy directly:');
  console.log('   backend.phases.build.commands:');
  console.log('     - npx cdk deploy --require-approval never --app="npx tsx -C cdk cdk-blocks/index.cdk.ts"');
  console.log('');
  console.log('This gives you full control over the CDK stack while keeping');
  console.log('Amplify Hosting for CI/CD and frontend deployment.');
  console.log('──────────────────────────────────────────────────────────────────');
  console.log('');
}

async function handleAmplifyYml(targetDir: string) {
  const ymlPath = join(targetDir, 'amplify.yml');

  if (await exists(ymlPath)) {
    let yml = await readFile(ymlPath, 'utf-8');
    if (yml.includes('--conditions=cdk')) {
      console.log('  ✓ amplify.yml already has CDK conditions');
      return;
    }
    if (yml.includes('npx ampx pipeline-deploy')) {
      yml = yml.replace(
        /^(\s*-\s*)(npx ampx pipeline-deploy.*)/m,
        '$1export NODE_OPTIONS="--conditions=cdk"\n$1$2'
      );
      await writeFile(ymlPath, yml);
      console.log('  ✓ Modified amplify.yml (added CDK conditions)');
    } else if (yml.includes('backend:')) {
      yml = yml.replace(
        /(backend:\s*\n\s*phases:\s*\n\s*build:\s*\n\s*commands:\s*\n)/,
        '$1        - export NODE_OPTIONS="--conditions=cdk"\n'
      );
      await writeFile(ymlPath, yml);
      console.log('  ✓ Modified amplify.yml (added CDK conditions)');
    } else {
      console.log('  ⚠️  amplify.yml exists but could not detect where to add NODE_OPTIONS.');
      console.log('     Please add this to your backend build commands manually:');
      console.log('       - export NODE_OPTIONS="--conditions=cdk"');
    }
  } else {
    const yml = `version: 1
backend:
  phases:
    build:
      commands:
        - export NODE_OPTIONS="--conditions=cdk"
        - npx ampx pipeline-deploy --branch $AWS_BRANCH --app-id $AWS_APP_ID
frontend:
  phases:
    build:
      commands:
        - npm run build
  artifacts:
    baseDirectory: dist
    files:
      - '**/*'
  cache:
    paths:
      - node_modules/**/*
`;
    await writeFile(ymlPath, yml);
    console.log('  ✓ Created amplify.yml');
  }
}

// ─── the platform integration ───────────────────────────────────────────────────────

/**
 * Config filenames in the order NEXT.JS resolves them (it loads the first
 * match, verified against `CONFIG_FILES` in next/dist/shared/lib/constants;
 * `.mts` last, on a Node.js that runs TypeScript).
 * Wrapping must target the file Next will actually load, not our preference.
 */
const NEXT_CONFIG_FILES = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.mts'];

async function findNextConfigs(targetDir: string): Promise<string[]> {
  const configs: string[] = [];
  for (const candidate of NEXT_CONFIG_FILES) {
    if (await exists(join(targetDir, candidate))) configs.push(candidate);
  }
  return configs;
}

/**
 * Non-comment lines of an overlay template's `gitignore`, in order, minus the
 * ones addBlocksWorkspace() adds on its own (node_modules and the secret patterns).
 */
async function overlayGitignoreEntries(templateDir: string): Promise<string[]> {
  const text = await readFile(join(templateDir, 'gitignore'), 'utf-8');
  const own = new Set(['node_modules', 'node_modules/', ...SECRET_GITIGNORE_ENTRIES, ...SECRET_GITIGNORE_EXCEPTIONS]);
  return text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#') && !own.has(line));
}

/**
 * Wraps the project's next.config default export with withBlocks().
 *
 * Conservative on purpose: only the untouched create-next-app shape
 * (`export default someIdent;`) is rewritten automatically. Anything else
 * (already wrapped, HOF exports, CJS exports, conditional exports) gets
 * printed instructions instead of a risky edit.
 */
async function wrapNextConfig(targetDir: string): Promise<void> {
  const configs = await findNextConfigs(targetDir);
  // "Already wrapped" needs evidence of the actual wiring (an import of
  // `cdk-blocks/next` or a wrapped export), not just the token `withBlocks(`
  // anywhere in the file (which a comment would false-positive).
  const WRAPPED = /from ['"]cdk-blocks\/next['"]|require\(['"]cdk-blocks\/next['"]\)|(?:export default|module\.exports\s*=)\s*withBlocks\s*\(/;
  const importLine = `import { withBlocks } from 'cdk-blocks/next';\n`;

  if (configs.length === 0) {
    await writeFile(join(targetDir, 'next.config.ts'), `${importLine}\nexport default withBlocks({});\n`);
    console.log('  ✓ Created next.config.ts with withBlocks()');
    return;
  }

  // Next loads only the first match; warn when others would shadow silently.
  const configFile = configs[0];
  if (configs.length > 1) {
    console.log(`  ⚠️  Multiple Next.js configs found (${configs.join(', ')}). Next.js loads ${configFile}; wrapping that one.`);
  }

  const configPath = join(targetDir, configFile);
  const src = await readFile(configPath, 'utf-8');
  if (WRAPPED.test(src)) {
    console.log(`  ✓ ${configFile} already wrapped with withBlocks(), skipping`);
    return;
  }

  // The whole statement, ending the file: `export default isProd\n  ? a : b;` is a custom shape, not `export default isProd`.
  const defaultExport = src.match(/export default (\w+)\s*;?\s*$/);
  if (defaultExport) {
    const wrapped = importLine + src.replace(defaultExport[0], `export default withBlocks(${defaultExport[1]});\n`);
    await writeFile(configPath, wrapped);
    console.log(`  ✓ Modified ${configFile} (wrapped default export with withBlocks())`);
  } else {
    // Print instructions in the module system the config actually uses.
    const isCjs = /module\.exports\s*=/.test(src);
    console.log(`  ⚠️  ${configFile} has a custom shape. Wrap it yourself:`);
    if (isCjs) {
      console.log(`     const { withBlocks } = require('cdk-blocks/next');`);
      console.log(`     module.exports = withBlocks(yourConfig);`);
    } else {
      console.log(`     import { withBlocks } from 'cdk-blocks/next';`);
      console.log(`     export default withBlocks(yourConfig);`);
    }
  }
}

/**
 * The warning for a platform config that declares the platform's own backend
 * (its database, sign-in and data API), or undefined. CDK Blocks is added
 * either way; the warning is about running two sign-in systems in one app.
 */
export function platformBackendWarning(config: unknown, file: string): string[] | undefined {
  const backend = (config as Record<string, unknown> | null)?.[PLATFORM_BACKEND_KEY];
  if (backend === undefined || backend === null) return undefined;
  return [
    `  ⚠️  ${file} declares a \`${PLATFORM_BACKEND_KEY}\` block: ${PLATFORM_NAME}'s own database, sign-in and data API.`,
    `     CDK Blocks adds a second backend with its own users. Use one of them for sign-in, or`,
    `     users will have two accounts and two sessions. Continuing.`,
  ];
}

async function integrateWithPlatform(targetDir: string, skipConfirm = false, skipInstall = false, opts: { quiet?: boolean; region?: string; newApp?: boolean } = {}) {
  const marker = (await findPlatformMarker(targetDir)) ?? PLATFORM_MARKER_FILE;
  console.log(`\n🔍 Detected ${PLATFORM_NAME} project (${marker} found)\n`);
  // Before anything is written.
  await refuseWorkspaceForPlatform(targetDir);
  const appRegion = opts.region ?? await resolvePlatformRegion();

  // Validate BEFORE mutating anything: a malformed package.json must fail
  // cleanly here, not crash mid-integration with cdk-blocks/ half-copied.
  let existingPkg: any;
  try {
    existingPkg = JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf-8'));
  } catch {
    console.error('  ✗ Could not parse package.json. Fix it and re-run.');
    process.exit(1);
  }
  // How the app installs (its package manager), decided before anything is written.
  const install = await resolveInstallTarget(targetDir);
  const blocksDest = join(targetDir, 'cdk-blocks');
  if (await exists(blocksDest)) {
    console.error('  ✗ cdk-blocks/ already exists. Aborting to avoid overwriting.');
    process.exit(1);
  }

  // The platform config is only read, never written: the app name for the
  // printed steps, and whether it declares the platform's own backend. A
  // config that isn't valid JSONC fails here, before anything is written.
  let appName: string | undefined;
  let platformConfig: unknown;
  try {
    platformConfig = parseJsonc(await readFile(join(targetDir, marker), 'utf-8')).value;
    const name = (platformConfig as { name?: unknown } | null)?.name;
    appName = typeof name === 'string' && name ? name : undefined;
  } catch (err) {
    if (err instanceof JsoncError) {
      console.error(`  ✗ ${marker} is not valid JSONC (${err.message}). Fix it and re-run.`);
      process.exit(1);
    }
    throw err;
  }

  // cdk.json carries the stack region for the CDK Blocks tasks (destroy,
  // secret), next to .cdk-blocks/config.json. A cdk.json that runs another CDK
  // app is the project's own: it is never edited (adding a region would move
  // that app's stacks), so the CLI stops before anything is written. One that
  // runs this backend gets the region added when it has none; one with another
  // region is refused, so a region the developer set is never changed.
  const cdkJsonDest = join(targetDir, 'cdk.json');
  let existingCdkJson: { src: string; value: Record<string, unknown> } | undefined;
  if (await exists(cdkJsonDest)) {
    const src = await readFile(cdkJsonDest, 'utf-8');
    let value: unknown;
    try {
      value = JSON.parse(src);
    } catch {
      value = undefined;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      console.error('  ✗ Could not read cdk.json as a JSON object. Fix it and re-run. Nothing was written.');
      process.exit(1);
    }
    const ours = JSON.parse(await readFile(join(__dirname, '../templates', OVERLAY_TEMPLATE, 'cdk.json'), 'utf-8')).app;
    const { app, region } = value as { app?: unknown; region?: unknown };
    // No `app` runs nothing (an empty or context-only file): ours is added.
    if (app !== undefined && app !== ours) {
      console.error(`  ✗ cdk.json runs another CDK app (${JSON.stringify(app)}), and the CDK Blocks backend needs cdk.json for its own.`);
      console.error(`    Move your CDK app's settings out of cdk.json (for example into a subfolder), then re-run. Nothing was written.`);
      process.exit(1);
    }
    if (region !== undefined && region !== appRegion) {
      console.error(`  ✗ cdk.json sets "region": ${JSON.stringify(region)}, but the AWS CLI's Region, where the ${PLATFORM_NAME} app and its backend go, is ${appRegion}.`);
      console.error(`    The CLI leaves a region you set alone. Nothing was written. Use the same Region for both (change one of them) and re-run.`);
      process.exit(1);
    }
    existingCdkJson = { src, value: value as Record<string, unknown> };
  }
  const cdkPlanLine = !existingCdkJson
    ? '  CREATE  cdk.json              (CDK configuration)'
    : existingCdkJson.value.app === undefined
      ? `  MODIFY  cdk.json              (adds the CDK Blocks app and "region": "${appRegion}")`
      : existingCdkJson.value.region === undefined
      ? `  MODIFY  cdk.json              (adds "region": "${appRegion}")`
      : '  KEEP    cdk.json              (already in the stack region)';

  const existingConfigs = await findNextConfigs(targetDir);
  const configPlanLine = existingConfigs.length === 0
    ? '  CREATE  next.config.ts        (with withBlocks())'
    : `  MODIFY  ${existingConfigs[0].padEnd(20)}(wraps config with withBlocks())`;

  console.log(`This will add an AWS CDK Blocks backend to your ${PLATFORM_NAME} Next.js app:`);
  console.log('');
  console.log('  CREATE  cdk-blocks/           (CDK Blocks backend workspace)');
  console.log(cdkPlanLine);
  console.log(configPlanLine);
  console.log('  MODIFY  package.json          (adds workspace, deps, scripts; points `dev` at the CDK Blocks dev loop)');
  console.log('  MODIFY  .gitignore            (adds CDK Blocks entries)');
  console.log(`  KEEP    ${marker.padEnd(22)}(unchanged: ${PLATFORM_NAME} builds and hosts the site as before)`);
  console.log('');
  if (!appName) {
    console.log(`  ⚠️  ${marker} has no "name". Add one before \`npm run deploy\`: it names the ${PLATFORM_NAME} app from it.`);
    console.log('');
  }
  const backendWarning = platformBackendWarning(platformConfig, marker);
  if (backendWarning) {
    for (const line of backendWarning) console.log(line);
    console.log('');
  }
  console.log('No changes will be committed. Review the diff before committing.');
  console.log('');

  const proceed = skipConfirm || await confirm('Proceed?');
  if (!proceed) {
    console.log('Aborted.');
    process.exit(0);
  }

  console.log('\n📦 Adding CDK Blocks backend...\n');

  // From the published CLI, check the `aws-cdk-blocks` placeholder below has a
  // range before anything is written (addBlocksWorkspace stamps it later).
  const blocksDeps = { 'aws-cdk-blocks': '*' };
  if (!(await isLocalMonorepo())) stampBlocksVersions({ ...blocksDeps }, await loadStampedVersions());

  // 1. Copy cdk-blocks/ from the external-hosting overlay template: minimal hello()
  // backend, the CDK stack with ManagedHosting (which deploys the site to
  // Amplify), and the withBlocks() plugin exported as `cdk-blocks/next`. An
  // app that exists already gets `existingApp: true`: the stack then uses the
  // app as it is, rather than create one with the same name.
  const templateDir = join(__dirname, '../templates', OVERLAY_TEMPLATE);
  await cp(join(templateDir, 'cdk-blocks'), blocksDest, { recursive: true });
  if (!opts.newApp) {
    const cdkApp = join(blocksDest, 'index.cdk.ts');
    await writeFile(cdkApp, withExistingApp(await readFile(cdkApp, 'utf-8')));
  }
  console.log('  ✓ Created cdk-blocks/');

  // Generate .cdk-blocks/config.json with a unique stackId.
  // telemetry.projectId is written now because core writes one on the first
  // deploy or dev run when it is missing, which would leave the committed file
  // modified after every fresh checkout's first `npm run deploy`.
  const stackId = generateStackId(existingPkg.name || basename(resolve(targetDir)));
  await mkdir(join(targetDir, '.cdk-blocks'), { recursive: true });
  const blocksConfig = { stackId, telemetry: { projectId: randomUUID() } };
  await writeFile(join(targetDir, '.cdk-blocks', 'config.json'), JSON.stringify(blocksConfig, null, 2) + '\n');

  // 2. Copy cdk.json, with the stack region: the CDK Blocks deploy, destroy and
  // secret checks read `region` there before the AWS profile's, so they reach
  // the stack in the platform's region from any machine.
  if (!existingCdkJson) {
    const cdkJson = JSON.parse(await readFile(join(templateDir, 'cdk.json'), 'utf-8'));
    await writeFile(cdkJsonDest, JSON.stringify({ ...cdkJson, region: appRegion }, null, 2) + '\n');
    console.log('  ✓ Created cdk.json');
  } else if (existingCdkJson.value.app === undefined || existingCdkJson.value.region === undefined) {
    const template = JSON.parse(await readFile(join(templateDir, 'cdk.json'), 'utf-8'));
    const value = existingCdkJson.value.app === undefined
      ? { ...template, ...existingCdkJson.value, app: template.app, region: appRegion }
      : { ...existingCdkJson.value, region: appRegion };
    await writeFile(cdkJsonDest, stringifyLike(existingCdkJson.src, value));
    console.log(`  ✓ Modified cdk.json (${existingCdkJson.value.app === undefined ? 'added the CDK Blocks app and' : 'added'} "region": "${appRegion}")`);
  }

  // 3. Wrap next.config with withBlocks(). It inlines BLOCKS_API_URL into the
  // bundles (required on the platform, where the CDK Blocks Hosting construct
  // isn't in play), serves the API on the site's origin, and pins the Turbopack root.
  await wrapNextConfig(targetDir);

  // 4. Point `dev` at the CDK Blocks dev loop. addBlocksWorkspace() never
  // overwrites an existing script, but here the overwrite is the point: the
  // CDK Blocks dev server becomes the front door (it serves the API in-process
  // and spawns/proxies `next dev` itself). The original script is preserved
  // as `dev:next` so nothing is lost. This runs BEFORE addBlocksWorkspace so
  // every local file edit lands before `npm install`: an install failure
  // then leaves the project consistent, just uninstalled.
  // The overlay's scripts (templates/external-hosting/package.json): `prebuild`
  // regenerates the gitignored cdk-blocks/client.js before `next build` on the
  // platform's build, and the rest are the usual CDK Blocks tasks.
  const templatePkg = JSON.parse(await readFile(join(templateDir, 'package.json'), 'utf-8'));
  const overlayScripts: Record<string, string> = templatePkg.scripts;
  const devScript = overlayScripts.dev;
  const pkgPath = join(targetDir, 'package.json');
  const pkgSrc = await readFile(pkgPath, 'utf-8');
  const pkg = JSON.parse(pkgSrc);
  if (!pkg.scripts) pkg.scripts = {};
  if (pkg.scripts.dev !== devScript) {
    if (pkg.scripts.dev && !pkg.scripts['dev:next']) {
      pkg.scripts['dev:next'] = pkg.scripts.dev;
    }
    pkg.scripts.dev = devScript;
    await writeFile(pkgPath, stringifyLike(pkgSrc, pkg));
    console.log('  ✓ Pointed `npm run dev` at the CDK Blocks dev loop (previous dev script kept as `dev:next`)');
  }

  // 5. Add the CDK Blocks workspace (package.json, .gitignore, deps, install, last).
  // Source devDeps versions from the template's package.json (single source of truth).
  const tplDevDeps = templatePkg.devDependencies || {};
  const scripts = await addBlocksWorkspace(targetDir, {
    // `*` is a placeholder: addBlocksWorkspace stamps it with the CLI's range.
    deps: blocksDeps,
    devDeps: {
      'aws-cdk-lib': tplDevDeps['aws-cdk-lib'] || '2.257.0',
      'aws-cdk': tplDevDeps['aws-cdk'] || '^2.1147.0',
      'constructs': tplDevDeps['constructs'] || '^10.6.0',
      'tsx': tplDevDeps['tsx'] || '^4.7.0',
      'esbuild': tplDevDeps['esbuild'] || '^0.27.1',
      '@types/node': tplDevDeps['@types/node'] || '^22.12.0',
    },
    scripts: overlayScripts,
    // templates/external-hosting/gitignore: the CDK Blocks build artifacts, the platform's build
    // output and the same secret patterns every standalone template ignores.
    gitignoreEntries: [...await overlayGitignoreEntries(templateDir), `${PLATFORM_BUILD_OUTPUT_DIR}/`],
    skipInstall,
    install,
  });
  // 6. A root @aws-cdk-blocks/core at the range aws-cdk-blocks declares, so npm
  // keeps one copy (see ./core-range.ts). Needs the installed tree to read the range.
  const core = syncCoreRange(targetDir);
  if (core.status === 'added' || core.status === 'updated') {
    console.log(`  ✓ Added ${CORE_PACKAGE}@${core.range} as a root dependency (the range ${BLOCKS_PACKAGE} declares; keeps one copy of core)`);
    if (!skipInstall) installDependencies(install);
  } else if (core.status === 'unknown') {
    console.log(`  ⚠️  After \`npm install\`, add a root ${CORE_PACKAGE} at the range node_modules/${BLOCKS_PACKAGE}/package.json declares,`);
    console.log(`     e.g. \`npm install ${CORE_PACKAGE}@<that range>\`. Without it npm can install several copies of core.`);
  }
  if (scripts.prebuild !== 'prebuild') {
    console.log(`  ⚠️  package.json already has a prebuild script, so the client generation went to \`${scripts.prebuild}\`.`);
    console.log(`     ${PLATFORM_NAME} builds run \`npm run build\`; add \`npm run ${scripts.prebuild}\` to your prebuild, or the build has no cdk-blocks/client.js.`);
  }
  if (scripts.deploy !== 'deploy') {
    console.log(`  ⚠️  package.json already has a deploy script, so the CDK Blocks deploy is \`npm run ${scripts.deploy}\`.`);
  }

  console.log(`\n✓ CDK Blocks backend added to your ${PLATFORM_NAME} app!\n`);
  // The greenfield path prints its own next steps after this.
  if (opts.quiet) return;
  console.log('Next steps:');
  console.log('  npm run dev             # Local dev loop: API + frontend, no AWS needed');
  console.log(`  npm run ${scripts.sandbox.padEnd(15)} # Deploy the CDK Blocks backend to your AWS sandbox`);
  printTaskNames(scripts);
  printPlatformDeploy(appName, appRegion, { script: scripts.deploy, existingApp: true });
  console.log('Import your API in frontend code:');
  console.log('  import { api } from \'cdk-blocks\'');
  console.log('');
}

// ─── New app hosted on the platform (--host) ─────────────────────────────────

/**
 * `create-blocks-app <dir> --host <platform>`: the same app a developer gets by
 * running create-next-app, the platform's `create`, then this CLI.
 * Everything is checked before anything is created.
 */
async function createHostedApp(targetDir: string, opts: { skipInstall: boolean }) {
  const appName = basename(targetDir);
  try {
    checkTargetDir(targetDir);
    checkAppName(appName);
  } catch (err) {
    if (err instanceof GreenfieldError) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  // Before anything is created: not inside an npm workspace, and the Region the app goes in.
  await refuseWorkspaceForPlatform(targetDir);
  const region = await resolvePlatformRegion();
  let step = 'create the Next.js app';
  try {
    createNextApp(targetDir, { skipInstall: opts.skipInstall });
    step = `write ${PLATFORM_CONFIG_FILES[0]}`;
    const config = await writePlatformConfig(targetDir, appName);
    console.log(`  ✓ Created ${config} (app ${appName}; the stock ${PLATFORM_NAME} build for a Next.js app)`);

    // Same function as an existing app with a platform config file.
    step = 'add the CDK Blocks backend';
    await integrateWithPlatform(targetDir, true, opts.skipInstall, { quiet: true, region, newApp: true });
  } catch (err) {
    console.error(`\n✗ Could not ${step}: ${(err as Error).message.split('\n')[0]}`);
    console.error(`  ${targetDir} may be partly created. Fix the cause, delete the directory, and run the command again.`);
    process.exit(1);
  }
  printGreenfieldNextSteps(targetDir, appName, opts.skipInstall, region);
}

// ─── Init into existing project ─────────────────────────────────────────────

/**
 * The template's `blocks` settings that suit any existing project: the dev server
 * `port` and the backend-only `frontend: false`. The template's frontend settings
 * describe the template's own frontend, not the project's, so they are left out and
 * the dev task detects the project's frontend dev server from its dependencies.
 * `undefined` when nothing is left to copy.
 */
function backendDevConfig(blocks: unknown): Record<string, unknown> | undefined {
  const dev = (blocks as { dev?: Record<string, unknown> } | undefined)?.dev;
  if (!dev || typeof dev !== 'object') return undefined;
  const kept: Record<string, unknown> = {};
  if (dev.port !== undefined) kept.port = dev.port;
  if (dev.frontend !== undefined) kept.frontend = dev.frontend;
  return Object.keys(kept).length > 0 ? { dev: kept } : undefined;
}

/**
 * The major version of the project's `@sveltejs/kit`: the installed one when
 * `node_modules` has it, else the lowest major its `package.json` range allows
 * (`^3.2.0` is 3). `undefined` when the project doesn't use SvelteKit, or the
 * range names no version (`latest`, `workspace:*`).
 */
async function svelteKitMajor(targetDir: string, pkg: PackageDeps): Promise<{ major: number; installed?: string } | undefined> {
  const installed: unknown = await readFile(join(targetDir, 'node_modules', '@sveltejs', 'kit', 'package.json'), 'utf-8')
    .then((text) => JSON.parse(text).version, () => undefined);
  if (typeof installed === 'string' && /^\d+\./.test(installed)) {
    return { major: Number.parseInt(installed, 10), installed };
  }
  const range = pkg.devDependencies?.['@sveltejs/kit'] ?? pkg.dependencies?.['@sveltejs/kit'];
  const match = typeof range === 'string' ? /^\s*(?:[~^]|>=?|=)?\s*v?(\d+)/.exec(range) : null;
  return match ? { major: Number.parseInt(match[1], 10) } : undefined;
}

/**
 * Stops before anything is written when the project uses a SvelteKit version
 * the Hosting construct can't deploy (SvelteKit 3, which `npx sv create`
 * scaffolds). Synth would refuse it too, so adding the backend now would only
 * leave the project half set up. Prints the versions to pin instead.
 */
async function refuseUnsupportedSvelteKit(targetDir: string): Promise<void> {
  const pkg: PackageDeps = JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf-8'));
  const kit = await svelteKitMajor(targetDir, pkg);
  if (!kit || kit.major < 3) return;
  console.error(`Error: SvelteKit ${kit.major} is not supported yet${kit.installed ? ` (installed: ${kit.installed})` : ''}.`);
  console.error('AWS CDK Blocks Hosting deploys SvelteKit 2 (@sveltejs/kit >=2.0.0 <3.0.0) with');
  console.error('@sveltejs/adapter-node 5 and the SvelteKit config in svelte.config.js.');
  console.error('');
  console.error('Pin the SvelteKit 2 toolchain, move the config back to svelte.config.js, then run this command again:');
  console.error('  npm install -D @sveltejs/kit@^2 @sveltejs/adapter-node@^5 @sveltejs/vite-plugin-svelte@^5 vite@^6');
  console.error('SvelteKit 3 support is tracked in https://github.com/aws/cdk-blocks/issues/984. Nothing was written.');
  process.exit(1);
}

async function integrateWithExistingProject(targetDir: string, templateName = 'default', skipConfirm = false, skipInstall = false) {
  await refuseUnsupportedSvelteKit(targetDir);
  // Overlay templates (amplify, external-hosting) ship only overlay snippets keyed to a
  // detected project type. Applying one to an arbitrary existing project
  // half-integrates a broken hybrid (and previously crashed partway for
  // amplify). Same catalog-flag guard as createFreshProject.
  const overlayEntry = (await loadTemplateCatalog()).find(t => t.name === templateName);
  if (overlayEntry?.overlayOnly) {
    console.error(`Error: The \`${templateName}\` template is an overlay that's auto-selected`);
    console.error('when the CLI detects a compatible existing project. It cannot be');
    console.error('applied to other projects with --template.');
    console.error('');
    console.error('To add CDK Blocks to this project, pick a non-overlay template:');
    console.error('  npx @aws-cdk-blocks/create-blocks-app . --template default');
    process.exit(1);
  }

  const install = await resolveInstallTarget(targetDir);
  const { packageManager } = install;
  const runScript = (script: string) => runCommand(packageManager, script);
  console.log('\n🔍 Detected existing project (package.json found)\n');
  console.log('This will add an AWS CDK Blocks backend to your project:');
  console.log('');
  console.log('  CREATE  cdk-blocks/           (CDK Blocks backend workspace)');
  console.log('  CREATE  cdk.json              (CDK configuration)');
  printPackageJsonChanges(targetDir, install);
  console.log('  MODIFY  .gitignore            (adds CDK Blocks entries, node_modules if missing, and secret and key-material patterns)');
  console.log('');

  const proceed = skipConfirm || await confirm('Proceed?');
  if (!proceed) {
    console.log('Aborted.');
    process.exit(0);
  }

  console.log('\n📦 Adding CDK Blocks backend...\n');

  // From the published CLI, check the `@aws-cdk-blocks/*` placeholder below has a
  // range before anything is written (addBlocksWorkspace stamps it later).
  const blocksDeps = { 'aws-cdk-blocks': '*' };
  if (!(await isLocalMonorepo())) stampBlocksVersions({ ...blocksDeps }, await loadStampedVersions());

  // 1. Copy cdk-blocks/ from the requested template. The dev task detects the
  // project's own frontend dev server (`next dev` or `vite`) from its dependencies,
  // so only the template's backend settings are copied below.
  const templateDir = join(__dirname, '../templates', templateName);
  const awsBlocksSrc = join(templateDir, 'cdk-blocks');
  const awsBlocksDest = join(targetDir, 'cdk-blocks');

  if (await exists(awsBlocksDest)) {
    console.error('  ✗ cdk-blocks/ already exists. Aborting to avoid overwriting.');
    process.exit(1);
  }

  await cp(awsBlocksSrc, awsBlocksDest, { recursive: true });
  const existingPkg = JSON.parse(await readFile(join(targetDir, 'package.json'), 'utf-8'));
  await writeBackendTsconfig(awsBlocksDest, existingPkg);
  await fitHostingToFramework(join(awsBlocksDest, 'index.cdk.ts'), detectProjectFramework(existingPkg));

  // Generate blocks/config.json with a unique stackId
  const baseName = (existingPkg.name || basename(resolve(targetDir)));
  const stackId = generateStackId(baseName);
  const blocksConfigDir = join(targetDir, '.cdk-blocks');
  await mkdir(blocksConfigDir, { recursive: true });
  await writeFile(join(blocksConfigDir, 'config.json'), JSON.stringify({ stackId }, null, 2));

  console.log('  ✓ Created cdk-blocks/');

  // 2. Copy cdk.json
  const cdkJsonDest = join(targetDir, 'cdk.json');
  if (!(await exists(cdkJsonDest))) {
    await cp(join(templateDir, 'cdk.json'), cdkJsonDest);
    console.log('  ✓ Created cdk.json');
  } else {
    console.log('  ⚠ cdk.json already exists, skipping');
  }

  // 3. Add CDK Blocks workspace (package.json, .gitignore, deps, install).
  // Source devDeps versions from the template's package.json — single source of truth.
  const templatePkg = JSON.parse(await readFile(join(templateDir, 'package.json'), 'utf-8'));
  const tplDevDeps = templatePkg.devDependencies || {};
  const tasks = templateTasks(templatePkg.scripts);
  const scripts = await addBlocksWorkspace(targetDir, {
    // `*` is a placeholder: addBlocksWorkspace stamps it with the CLI's range.
    // The copied cdk-blocks/ backend validates its API input with zod, at the template's version.
    deps: { ...blocksDeps, ...(templatePkg.dependencies?.zod && { zod: templatePkg.dependencies.zod }) },
    devDeps: {
      'aws-cdk-lib': tplDevDeps['aws-cdk-lib'] || '2.257.0',
      'aws-cdk': tplDevDeps['aws-cdk'] || '^2.1147.0',
      'constructs': tplDevDeps['constructs'] || '^10.6.0',
      'tsx': tplDevDeps['tsx'] || '^4.7.0',
      // `@aws-cdk-blocks/core` reads the API's types with it for the OpenRPC spec, and the
      // steps printed below typecheck with `tsc -b`. A peer of core, but listed here too
      // for installs that skip peers (Yarn Berry, `--legacy-peer-deps`).
      'typescript': tplDevDeps['typescript'] || '^5.9.3',
      'esbuild': tplDevDeps['esbuild'] || '^0.27.1',
      '@types/node': tplDevDeps['@types/node'] || '^22.12.0',
    },
    scripts: { ...tasks, 'dev:server': tasks.dev },
    blocksConfig: backendDevConfig(templatePkg.blocks),
    gitignoreEntries: ['.cdk-blocks-sandbox', 'cdk.out/', 'cdk-blocks/client.js', 'cdk-blocks/blocks.spec.json', '.cdk-blocks/local/', '.bb-data/'],
    skipInstall,
    install,
  });
  await tailorTaskExamples(awsBlocksDest, scripts, ['index.ts', 'index.cdk.ts']);

  console.log('\n✓ CDK Blocks backend added to your project!\n');
  console.log('Next steps:');
  console.log(`  ${runScript(scripts.sandbox)}  # Deploy backend to your AWS sandbox`);
  console.log(`  ${runScript(scripts['dev:server'])}  # Run local dev server`);
  console.log(`  ${runScript(scripts.help)}  # List CDK Blocks tasks`);
  console.log(`  ${runScript(scripts.docs)}  # Browse Building Block documentation`);
  printTaskNames(scripts);
  console.log('');
  console.log('Import your API in frontend code:');
  console.log('  import { api } from \'cdk-blocks\'');
  console.log('');
  printTypeScriptSteps(existingPkg);
}

/** The guide section with the TypeScript steps below, also for apps scaffolded before templates split their tsconfig. */
const TYPESCRIPT_STEPS_URL =
  'https://github.com/aws/cdk-blocks/blob/main/docs/guides/upgrading-older-apps.md#keep-node-types-out-of-the-frontend';

/** The dependencies of a project's package.json. */
interface PackageDeps {
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

/** Whether the project builds with Next.js, whose `next build` ignores project references when it type-checks. */
function usesNext(pkg: PackageDeps): boolean {
  return Boolean(pkg.dependencies?.next || pkg.devDependencies?.next);
}

/** The frameworks `Hosting` detects from a project's package.json (`detectFramework` in `@aws-cdk-blocks/hosting/adapters`). */
export type ProjectFramework = 'nextjs' | 'nitro' | 'astro' | 'sveltekit' | 'spa';

/** The packages that make a project a Nitro app (Nuxt and the other Nitro frameworks), in the order Hosting checks them. */
const NITRO_PACKAGES = ['nuxt', 'nitropack', '@solidjs/start', '@analogjs/platform-server', '@tanstack/start'];

/**
 * The framework `Hosting` detects for a project from its package.json, by the rules of
 * `detectFramework` in `@aws-cdk-blocks/hosting/adapters` (which this CLI doesn't load: the
 * project may not have installed it yet). A test checks that the two agree.
 */
export function detectProjectFramework(pkg: PackageDeps & { peerDependencies?: Record<string, unknown> }): ProjectFramework {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  if ('next' in deps) return 'nextjs';
  if (NITRO_PACKAGES.some(name => name in deps)) return 'nitro';
  if ('astro' in deps) return 'astro';
  if ('@sveltejs/kit' in deps) return 'sveltekit';
  return 'spa';
}

/**
 * The template's build settings in its `Hosting` props: Vite's (`npm run build` into
 * `dist/`), or the Next.js template's. Matches LF or CRLF line endings (a Windows
 * checkout of the templates) and captures the ending so the edit keeps it.
 */
const TEMPLATE_BUILD_SETTINGS = /(\r?\n) {4}buildCommand: 'npm run build',\r?\n {4}(?:buildOutputDir: 'dist'|framework: 'nextjs'),\r?\n/;

/**
 * The template's `index.cdk.ts` source with its `Hosting` build settings replaced by
 * `framework: '<framework>'`, or `null` when the source has no build settings to
 * replace (see TEMPLATE_BUILD_SETTINGS). Exported for the test that checks every
 * template's `Hosting` matches.
 */
export function fitHostingSource(source: string, framework: Exclude<ProjectFramework, 'spa'>): string | null {
  const match = TEMPLATE_BUILD_SETTINGS.exec(source);
  if (!match) return null;
  const eol = match[1];
  return source.replace(TEMPLATE_BUILD_SETTINGS, `${eol}    framework: '${framework}',${eol}`);
}

/**
 * Fits the `Hosting` props in the copied backend's `index.cdk.ts` to the project's
 * framework. The template's are a Vite app's: `npm run build`, then deploy `dist/`.
 * The Next.js, Nuxt (Nitro), Astro and SvelteKit adapters build the app themselves,
 * with what their deploy needs (OpenNext; Astro's and SvelteKit's Node adapter,
 * which an app may not have installed), and read their own output dir. For such a
 * project the props name the framework and leave the build to the adapter:
 * running `npm run build` first fails an Astro app without a server adapter, and
 * `dist` is not where Nuxt, SvelteKit or Next.js write their build. When the
 * template's `Hosting` doesn't have the expected build settings, it prints the edit
 * to make by hand rather than leaving the Vite settings in silently.
 */
async function fitHostingToFramework(indexCdk: string, framework: ProjectFramework): Promise<void> {
  if (framework === 'spa' || !(await exists(indexCdk))) return;
  const source = await readFile(indexCdk, 'utf-8');
  const updated = fitHostingSource(source, framework);
  if (updated !== null) {
    await writeFile(indexCdk, updated);
  } else if (source.includes('new Hosting(')) {
    console.warn(`  ⚠ Could not set the ${framework} build settings in ${indexCdk}.`);
    console.warn(`    In its \`new Hosting(...)\` props, set \`framework: '${framework}'\` and remove \`buildCommand\` and \`buildOutputDir\`:`);
    console.warn(`    the ${framework} adapter builds the app and reads its own output dir.`);
  }
}

/**
 * Gives the copied backend its own TypeScript project, `cdk-blocks/tsconfig.json`,
 * with Node types (see printTypeScriptSteps): the template's, or the default
 * template's when the template ships none (the backend-only templates, the Amplify
 * overlay). Not in a Next.js project, which typechecks cdk-blocks/ as part of the
 * app: nothing there would build the project, and editors and the deploy bundling
 * (esbuild) would read it for backend files instead of the app's tsconfig.json,
 * without the app's "paths".
 */
async function writeBackendTsconfig(awsBlocksDest: string, pkg: PackageDeps): Promise<void> {
  const backendTsconfig = join(awsBlocksDest, 'tsconfig.json');
  if (usesNext(pkg)) {
    await rm(backendTsconfig, { force: true });
  } else if (!(await exists(backendTsconfig))) {
    await cp(join(__dirname, '../templates/default/cdk-blocks/tsconfig.json'), backendTsconfig);
  }
}

/**
 * Prints how to make an existing project's TypeScript build read the backend through
 * the project in `cdk-blocks/tsconfig.json`, which typechecks it with Node types.
 * Printed, never applied: the project's tsconfig and scripts are its own. A Next.js
 * project gets no steps: `next build` ignores project references when it
 * type-checks, so it keeps checking `cdk-blocks/` as part of the app.
 */
function printTypeScriptSteps(pkg: PackageDeps): void {
  if (usesNext(pkg)) {
    console.log('TypeScript: leave your Next.js tsconfig.json as it is. `next build` typechecks cdk-blocks/');
    console.log('as part of your app, with the Node types your tsconfig.json has when it sets no "types".');
  } else {
    console.log('TypeScript: cdk-blocks/tsconfig.json typechecks the backend with Node types. To keep them out');
    console.log('of your frontend, add "references": [{ "path": "./cdk-blocks" }] to the tsconfig that compiles');
    console.log('the code importing \'cdk-blocks\', and typecheck with `tsc -b --force` instead of `tsc`');
    console.log('(if the script used --noEmit, set "noEmit": true in that tsconfig instead).');
  }
  console.log(`Details: ${TYPESCRIPT_STEPS_URL}`);
  console.log('');
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function printUsage() {
  const catalog = await loadTemplateCatalog();
  const names = catalog.map(t => t.name);
  const widest = catalog.length ? Math.max(...catalog.map(t => t.name.length)) : 0;
  const templateList = catalog
    .map(t => `    ${t.name.padEnd(widest)}   ${t.description}`)
    .join('\n');
  const aliasList = Object.entries(TEMPLATE_ALIASES)
    .map(([from, to]) => `${from} → ${to}`)
    .join(', ');

  console.log(`Usage: create-blocks-app [directory] [options]

Create a new AWS CDK Blocks app or add it to an existing project.

The mode is auto-detected based on the target directory:

  1. Amplify project detected (amplify/backend.ts exists):
     Integrates CDK Blocks into your Amplify Gen 2 backend.

  2. ${PLATFORM_NAME} project detected (${PLATFORM_MARKER_FILE} exists, Next.js app):
     Injects a CDK Blocks backend into your ${PLATFORM_NAME} app: cdk-blocks/ workspace,
     withBlocks() next.config wrap, and the Blocks local dev loop. ${PLATFORM_MARKER_FILE}
     is left as is. \`npm run deploy\` deploys the backend, then the site to the
     existing ${PLATFORM_NAME} app.

  3. Existing project detected (package.json exists, no Amplify Gen 2 or ${PLATFORM_NAME}):
     Adds the cdk-blocks/ backend workspace to your project.
     Works with any framework — Vite, Next.js, SvelteKit, Astro, etc.

  4. Empty or new directory:
     Creates a standalone CDK Blocks starter app from a template. A directory
     that contains only benign metadata (e.g. .git, editor config) or an
     INSTRUCTIONS.md is still treated as empty; any other pre-existing file
     blocks scaffolding so it is never overwritten.

Arguments:
  directory              Target directory (default: ".")

Options:
  --template <name>      Template to use. For fresh projects it selects the
                         starter app; when adding to an existing project it
                         selects which cdk-blocks/ workspace to copy, e.g.
                         "nextjs" for a Next.js dev server (default: "default")

                         Available templates: ${names.join(', ')}

${templateList}

                         Former names (still accepted): ${aliasList}

  --skip-install         Skip installing dependencies
  --host ${PLATFORM_HOST.padEnd(15)} Create a new Next.js app hosted on ${PLATFORM_NAME}, with a CDK Blocks
                         backend: the same app you get by adding CDK Blocks to an
                         existing ${PLATFORM_NAME} Next.js app. The directory must be new or empty.
  -y, --yes              Skip confirmation prompts
  -h, --help             Show this help message

Examples:
  npx @aws-cdk-blocks/create-blocks-app                            Add CDK Blocks to current project
  npx @aws-cdk-blocks/create-blocks-app .                          Add CDK Blocks to current project
  npx @aws-cdk-blocks/create-blocks-app my-app                     Create a standalone CDK Blocks starter app
  npx @aws-cdk-blocks/create-blocks-app . --yes --template nextjs  Non-interactive scaffold with the Next.js template
  npx @aws-cdk-blocks/create-blocks-app my-app --host ${PLATFORM_HOST}       New Next.js app on ${PLATFORM_NAME} with a CDK Blocks backend
`);
}

async function create() {
  const args = process.argv.slice(2);
  let targetDir: string | null = null;
  let templateName = 'default';
  let skipConfirm = false;
  let skipInstall = false;
  let host: string | undefined;
  let templateGiven = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') {
      await printUsage();
      process.exit(0);
    } else if (args[i] === '--template' || args[i].startsWith('--template=')) {
      const value = args[i] === '--template' ? args[++i] : args[i].slice('--template='.length);
      if (!value || value.startsWith('-')) {
        console.error('Error: Missing value for --template.');
        console.error(`Run with --help for usage information.`);
        process.exit(1);
      }
      templateName = value;
      templateGiven = true;
    } else if (args[i] === '--host') {
      const value = args[i + 1];
      if (!value || value.startsWith('-')) {
        console.error(`Error: Missing value for ${args[i]}.`);
        process.exit(1);
      }
      host = value;
      i++;
    } else if (args[i] === '--yes' || args[i] === '-y') {
      skipConfirm = true;
    } else if (args[i] === '--skip-install') {
      skipInstall = true;
    } else if (args[i].startsWith('--telemetry-file')) {
      // Handled by telemetry module — skip (also skip the next arg if `--telemetry-file path` form)
      if (args[i] === '--telemetry-file' && i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
    } else if (args[i].startsWith('-')) {
      console.error(`Unknown option: ${args[i]}`);
      console.error(`Run with --help for usage information.`);
      process.exit(1);
    } else if (!targetDir) {
      targetDir = args[i];
    } else {
      console.error(`Unexpected argument: ${args[i]}`);
      console.error(`Run with --help for usage information.`);
      process.exit(1);
    }
  }

  if (host) {
    if (host !== PLATFORM_HOST) {
      console.error(`Error: --host ${host} is not supported. Supported: ${PLATFORM_HOST}.`);
      process.exit(1);
    }
    if (templateGiven) {
      console.error(`Error: --host creates a new ${PLATFORM_NAME}-hosted Next.js app; it can't be combined with --template.`);
      process.exit(1);
    }
    if (!targetDir) {
      console.error(`Error: --host needs the new app directory, e.g. \`create-blocks-app my-app --host ${PLATFORM_HOST}\`.`);
      process.exit(1);
    }
    const dir = resolve(targetDir);
    return trackCommand('create-blocks-app', () => createHostedApp(dir, { skipInstall }), {
      template: `${OVERLAY_TEMPLATE}-host`,
    });
  }

  templateName = resolveTemplateAlias(templateName);
  await validateTemplateName(templateName);

  const templatePkgVersion: string = JSON.parse(
    await readFile(join(__dirname, '../templates', templateName, 'package.json'), 'utf-8'),
  ).version;

  return trackCommand('create-blocks-app', async () => {
    const resolvedDir = resolve(targetDir || '.');

    // Mode 1: Amplify Gen 2 project detected
    if (await isAmplifyGen2Project(resolvedDir)) {
      await integrateWithAmplify(resolvedDir, skipConfirm, skipInstall);
      return;
    }

    // Mode 2: platform project detected (its config file). The overlay is
    // Next.js-specific. For other frameworks fall through to the generic
    // integration with a note.
    if (await isPlatformProject(resolvedDir) && await exists(join(resolvedDir, 'package.json'))) {
      if (await isNextJsProject(resolvedDir)) {
        if (templateName !== 'default' && templateName !== OVERLAY_TEMPLATE) {
          console.log(`\nℹ️  ${PLATFORM_NAME} project detected, so the external-hosting overlay is auto-selected and --template ${templateName} is ignored.`);
        }
        await integrateWithPlatform(resolvedDir, skipConfirm, skipInstall);
        return;
      }
      console.log(`\nℹ️  ${(await findPlatformMarker(resolvedDir)) ?? PLATFORM_MARKER_FILE} found, but this doesn't look like a Next.js app.`);
      console.log(`   ${PLATFORM_NAME} integration currently supports Next.js only, so using the standard integration instead.`);
    }

    // Mode 3: Existing project (package.json, no Amplify), triggered when the
    // resolved directory contains a package.json (covers no-arg, ".", or named dir)
    if (await exists(join(resolvedDir, 'package.json'))) {
      await integrateWithExistingProject(resolvedDir, templateName, skipConfirm, skipInstall);
      return;
    }

    // Mode 4: Create fresh project (empty/non-existent dir)
    if (await isEmptyDir(resolvedDir)) {
      if (!targetDir) {
        const tplDir = join(__dirname, '../templates', templateName);
        const tplPkg = JSON.parse(await readFile(join(tplDir, 'package.json'), 'utf-8'));
        const templateDisplayName = tplPkg.blocksTemplate || templateName;
        targetDir = join('blocks-demo-apps', `template-${templateDisplayName}`);
      }
      await createFreshProject(resolve(targetDir), templateName, skipInstall);
      return;
    }

    // None of the above: dir has entries that are not in the safe-to-scaffold allowlist.
    const conflicts = await conflictingEntries(resolvedDir);
    console.error('Error: Target directory is not empty and no package.json found.');
    console.error('');
    if (conflicts.length > 0) {
      console.error('The directory contains files that would conflict with scaffolding:');
      for (const entry of conflicts) console.error(`  ${entry}`);
      console.error('');
    }
    console.error('To add AWS CDK Blocks to an existing project, run from the project root:');
    console.error('  npx @aws-cdk-blocks/create-blocks-app');
    console.error('');
    console.error('To create a fresh CDK Blocks app, specify a new directory:');
    console.error('  npx @aws-cdk-blocks/create-blocks-app my-app');
    process.exit(1);
  }, { template: templateName, templateVersion: templatePkgVersion });
}

// Run the CLI only when this module is the entry point. Resolve argv[1]
// through its real path first so an npm bin symlink (node_modules/.bin/…)
// still matches this module's real file location. Resolve this module's
// path too: under `node --preserve-symlinks-main`, import.meta.url keeps
// the symlink path. Guarding the auto-run
// lets tests import the exported allowlist constants without scaffolding.
const entryArg = process.argv[1];
if (entryArg) {
  let entryUrl: string | undefined;
  let selfUrl = import.meta.url;
  try {
    entryUrl = pathToFileURL(realpathSync(entryArg)).href;
    selfUrl = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    entryUrl = pathToFileURL(entryArg).href;
  }
  if (selfUrl === entryUrl) {
    // A failed step (such as `npm install`) must fail the command, so `create-blocks-app app && cd app` stops there.
    create().catch((error: unknown) => {
      console.error(error instanceof Error ? `Error: ${error.message}` : error);
      process.exitCode = 1;
    });
  }
}
