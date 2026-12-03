// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Maps a PR's changed files to the E2E jobs they call for. e2e-selection.sh
// calls it for its default selection (the E2E trailer then overrides it).
//
// Usage: node scripts/ci/e2e-paths.mjs <base-ref> [<head-ref>]
//
// Prints `jobs:` and the job names, space-separated, on stdout, and the reason
// for each changed file on stderr. Exits non-zero on any error;
// e2e-selection.sh then runs every job, as it does when the jobs: line is
// missing.
//
// Each changed file falls in one class, checked in this order:
//
//   templates   A package's top-level *.md files (README.md, API.md,
//               CHANGELOG.md, ...): scripts/gen-block-docs.mjs ships them in the
//               docs the docs CLI reads, and E2E Templates and E2E Templates
//               (Windows) run that CLI on a scaffolded app. They start those two.
//               packages/blocks' also start Telemetry E2E, which runs the bare
//               `docs` listing (it reads the catalog in packages/blocks/README.md).
//   none        Docs and release metadata: other *.md files outside packages/
//               and test-apps/ (there they are content, such as template files
//               and knowledge base fixtures, or the package docs above),
//               anything in
//               .changeset/, and a root or workspace package.json or
//               package-lock.json whose diff changes only versions (a package's
//               own version, and the ranges it gives the workspace packages).
//               Also native/: the native SDKs, which native-sdk-e2e.yml tests
//               and no job here uses. A package's unit test files
//               (*.test.ts and the like), which the required Build, Unit Tests,
//               E2E Local check runs, except bb-database's src/e2e/ (the
//               Supabase job runs it) and template files. And CI code,
//               .github/ and scripts/ci/, and the repo checks in scripts/
//               (sink-guards/, check-*, lint-*, *-guard, and tests): a PR
//               that changes only CI picks the jobs it affects with the E2E
//               trailer (see detect-changes in pr-checks.yml).
//   workspace   A file in a workspace (the deepest one that holds it). It
//               selects every job whose test apps or packages (JOB_ROOTS)
//               depend on that workspace, directly or not. A workspace depends
//               on the workspace packages its package.json lists and on those
//               its files name in quotes ('aws-cdk-blocks',
//               '@aws-cdk-blocks/core/cdk'), since many import packages they
//               don't declare. A workspace no job depends on selects every
//               job: something may still use it by path.
//   all         Anything else: the root config, the lockfile, the build and
//               publish scripts in scripts/ (outside scripts/ci/), a directory
//               under packages/ or test-apps/ that is no workspace, and every
//               path this list doesn't name. Shared
//               packages (core, the aws-cdk-blocks umbrella) select every job
//               through the workspace rule, since every test app depends on
//               them.
//
// Tests: node --test scripts/ci/e2e-selection.test.mjs

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The workspaces each E2E job runs, as directories. A job also runs every
 * workspace these depend on. Keys are the job names e2e-selection.sh knows.
 */
export const JOB_ROOTS = {
	templates: ['packages/create-blocks-app'],
	'templates-windows': ['packages/create-blocks-app'],
	sandbox: ['test-apps/comprehensive', 'test-apps/comprehensive/cdk-blocks'],
	'sandbox-vpc': ['test-apps/vpc-smoke'],
	'compute-smoke': ['test-apps/compute-smoke', 'test-apps/compute-smoke/cdk-blocks'],
	production: ['test-apps/comprehensive', 'test-apps/comprehensive/cdk-blocks'],
	// npm run test:e2e:supabase runs bb-database's own E2E tests.
	supabase: ['packages/bb-database'],
	// The app-dir of each e2e-hosting matrix leg.
	hosting: [
		'test-apps/hosting-spa',
		'test-apps/hosting-spa/cdk-blocks',
		'test-apps/hosting-ssr',
		'test-apps/hosting-ssr/cdk-blocks',
		'test-apps/hosting-ssr-nuxt',
		'test-apps/hosting-ssr-nuxt/cdk-blocks',
		'test-apps/hosting-ssr-astro',
		'test-apps/hosting-ssr-astro/cdk-blocks',
		'test-apps/hosting-ssr-astro-default404',
		'test-apps/hosting-ssr-astro-default404/cdk-blocks',
		'test-apps/hosting-ssr-sveltekit',
		'test-apps/hosting-ssr-sveltekit/cdk-blocks',
		'test-apps/hosting-preview',
		'test-apps/hosting-preview/cdk-blocks',
	],
	// The suite runs create-blocks-app's CLI from its dist/, which the app
	// doesn't declare as a dependency.
	telemetry: ['test-apps/telemetry', 'packages/create-blocks-app'],
};

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

/**
 * The workspaces of the root package.json text `rootJson`, as a map from
 * directory to package.json, read with `read(path)` (text, or null when
 * missing). Supports plain directories and a trailing `/*`, expanded with
 * `list(dir)`.
 */
export function readWorkspaces(rootJson, read, list) {
	const patterns = JSON.parse(rootJson).workspaces;
	if (!Array.isArray(patterns)) throw new Error('the root package.json has no workspaces array');
	const dirs = [];
	for (const pattern of patterns) {
		const dir = pattern.replace(/\/+$/, '');
		if (/[*?[{!]/.test(dir.replace(/\/\*$/, ''))) throw new Error(`unsupported workspace pattern ${pattern}`);
		if (dir.endsWith('/*')) dirs.push(...list(dir.slice(0, -2)));
		else dirs.push(dir);
	}
	const workspaces = new Map();
	for (const dir of dirs) {
		const text = read(`${dir}/package.json`);
		if (text !== null) workspaces.set(dir, JSON.parse(text));
	}
	return workspaces;
}

/**
 * A quoted workspace package name in source text: 'aws-cdk-blocks' or
 * '@aws-cdk-blocks/<name>', with an optional subpath.
 */
export const SPECIFIER = /['"`]((?:@aws-cdk-blocks\/[\w.-]+)|aws-cdk-blocks)(?:\/[^'"`\s]*)?['"`]/g;

/** True for a line that is only a comment, whose package names import nothing. */
const COMMENT = /^\s*(?:\/\/|\/?\*|#)/;

/**
 * The package names `lines` import, as [path, name] pairs. `lines` are
 * [path, text] pairs of source lines.
 */
export function importsOf(lines) {
	const found = [];
	for (const [path, text] of lines) {
		if (COMMENT.test(text)) continue;
		for (const m of text.matchAll(SPECIFIER)) found.push([path, m[1]]);
	}
	return found;
}

/**
 * Each job's workspace directories: its JOB_ROOTS and everything they depend
 * on, by package.json and by `imports` ([path, name] pairs, see importsOf).
 */
export function jobClosures(workspaces, imports = []) {
	const dirByName = new Map([...workspaces].map(([dir, pkg]) => [pkg.name, dir]));
	const imported = new Map();
	for (const [path, name] of imports) {
		const owner = workspaceOf(path, workspaces);
		if (!owner || !dirByName.has(name)) continue;
		if (!imported.has(owner)) imported.set(owner, new Set());
		imported.get(owner).add(name);
	}
	const closures = {};
	for (const [job, roots] of Object.entries(JOB_ROOTS)) {
		const seen = new Set();
		const visit = (dir) => {
			if (seen.has(dir)) return;
			seen.add(dir);
			const pkg = workspaces.get(dir);
			const names = [...DEP_FIELDS.flatMap((field) => Object.keys(pkg[field] ?? {})), ...(imported.get(dir) ?? [])];
			for (const name of names) if (dirByName.has(name)) visit(dirByName.get(name));
		};
		for (const root of roots) {
			if (!workspaces.has(root)) throw new Error(`${root}, which E2E job ${job} runs, is not a workspace`);
			visit(root);
		}
		// Every E2E job runs the framework, so a job that doesn't reach core has
		// dependencies this can't see: count it as using every workspace.
		const core = dirByName.get('@aws-cdk-blocks/core');
		const blind = core ? !seen.has(core) : [...seen].every((dir) => roots.includes(dir));
		closures[job] = blind ? new Set(workspaces.keys()) : seen;
	}
	return closures;
}

/**
 * `entry` with the version in each workspace package's dependency range
 * blanked out, so only other changes remain. Only a plain version with an
 * optional ^ or ~ counts as a version; any other range ('*', 'file:..') is
 * kept whole, so changing it, or its operator, is not version-only.
 */
function withoutInternalRanges(entry, names) {
	const out = { ...entry };
	for (const field of DEP_FIELDS) {
		if (!out[field]) continue;
		out[field] = { ...out[field] };
		for (const [name, range] of Object.entries(out[field]))
			if (names.has(name)) out[field][name] = String(range).replace(/^([\^~]?)\d+\.\d+\.\d+(?:-[\w.]+)?$/, '$1<version>');
	}
	return out;
}

/** A package.json or package-lock.json with versions of workspace packages taken out. */
function versionless(path, text, workspaces) {
	const names = new Set([...workspaces.values()].map((pkg) => pkg.name));
	const value = JSON.parse(text);
	if (path === 'package-lock.json') {
		if (value.lockfileVersion !== 3) return text;
		const { version, ...rest } = value;
		const packages = { ...rest.packages };
		for (const [key, entry] of Object.entries(packages)) {
			if (key !== '' && !workspaces.has(key)) continue;
			const { version: _, ...unversioned } = entry;
			packages[key] = withoutInternalRanges(unversioned, names);
		}
		return JSON.stringify({ ...rest, packages });
	}
	const { version, ...rest } = value;
	return JSON.stringify(withoutInternalRanges(rest, names));
}

/** True when the diff of `path` from `before` to `after` changes only versions. */
function versionOnly(path, before, after, workspaces) {
	if (before === null || after === null) return false;
	try {
		return versionless(path, before, workspaces) === versionless(path, after, workspaces);
	} catch {
		return false;
	}
}

/**
 * True for a repo check in scripts/ (a guard, a lint, their tests), which
 * Local Build and Checks runs and nothing builds from.
 */
function isRepoCheck(path) {
	return (
		/^scripts\/(?:.*\/)?[^/]+\.test\.[cm]?[jt]sx?$/.test(path) ||
		path.startsWith('scripts/sink-guards/') ||
		/^scripts\/(?:check-[^/]+|lint-[^/]+|[^/]*-guard)\.[cm]?[jt]s$/.test(path)
	);
}

/** A test file's path without its extension: `src/agent.test` for src/agent.test.ts. */
const testStem = (path) => path.replace(/\.[cm]?[jt]sx?$/, '');

/** Matches a quoted relative import of a test module, capturing the specifier without extension. */
const TEST_SPECIFIER = /['"`](\.{1,2}\/(?:[^'"`\s]*\/)?[^/'"`\s]+\.test)(?:\.[cm]?[jt]sx?)?['"`]/g;

/**
 * The test modules that code other than tests imports, as paths without
 * extension, from [path, text] source lines. A unit test file such code
 * imports is no plain unit test.
 */
export function testImportsOf(lines) {
	const found = [];
	for (const [path, text] of lines) {
		if (/\.test\.[cm]?[jt]sx?$/.test(path) || COMMENT.test(text)) continue;
		for (const m of text.matchAll(TEST_SPECIFIER)) found.push(posix.join(posix.dirname(path), m[1]));
	}
	return found;
}

/** True for a package's unit test file, which no E2E job runs. */
function isUnitTest(path) {
	return (
		/^packages\/[^/]+\/(?:.*\/)?[^/]+\.test\.[cm]?[jt]sx?$/.test(path) &&
		!path.startsWith('packages/bb-database/src/e2e/') &&
		!/^packages\/[^/]+\/templates\//.test(path)
	);
}

/** True for a *.md file at a package's top level, which ships in the docs the docs CLI reads. */
const isPackageDoc = (path) => /^packages\/[^/]+\/[^/]+\.md$/i.test(path);

/** The jobs that run the docs CLI on the shipped docs of `path`, a package doc. */
const docsJobs = (path) =>
	path.startsWith('packages/blocks/') ? ['templates', 'templates-windows', 'telemetry'] : ['templates', 'templates-windows'];

/** True for a *.md file that only documents: not under test-apps/ or packages/. */
function isDoc(path) {
	if (!path.toLowerCase().endsWith('.md')) return false;
	return !path.startsWith('test-apps/') && !path.startsWith('packages/');
}

/** `path` for a log line, quoted, so no file name can start a line with a workflow command. */
const shown = (path) => JSON.stringify(path);

/** The deepest workspace directory that holds `path`, or undefined. */
function workspaceOf(path, workspaces) {
	let best;
	for (const dir of workspaces.keys())
		if (path.startsWith(`${dir}/`) && (!best || dir.length > best.length)) best = dir;
	return best;
}

/**
 * The E2E jobs `files` (the changed paths) call for, and why, as
 * `{ jobs, reasons }`. `before(path)` and `after(path)` give a file's text at
 * the merge base and the PR head (null when missing); `workspaces` is
 * readWorkspaces() and `imports` importsOf() at the head.
 */
export function selectJobs(files, { workspaces, imports = [], testImports = [], before, after }) {
	const imported = new Set(testImports);
	const closures = jobClosures(workspaces, imports);
	const all = Object.keys(JOB_ROOTS);
	const jobs = new Set();
	const reasons = [];
	for (const path of files) {
		const ws = workspaceOf(path, workspaces);
		const manifest = path === 'package-lock.json' || path === 'package.json' || (ws && path === `${ws}/package.json`);
		if (isPackageDoc(path)) {
			const docs = docsJobs(path);
			reasons.push(`${shown(path)}: package docs, which the docs CLI reads, so ${docs.join(', ')}`);
			for (const job of docs) jobs.add(job);
		} else if (isDoc(path) || path.startsWith('.changeset/')) {
			reasons.push(`${shown(path)}: docs or release notes, no E2E job`);
		} else if (isUnitTest(path) && !imported.has(testStem(path))) {
			reasons.push(`${shown(path)}: unit test, run by Build, Unit Tests, E2E Local, no E2E job`);
		} else if (path.startsWith('native/')) {
			reasons.push(`${shown(path)}: native SDK, tested by native-sdk-e2e.yml, no E2E job here`);
		} else if (isRepoCheck(path)) {
			reasons.push(`${shown(path)}: repo check, run by Local Build and Checks, no E2E job`);
		} else if (path.startsWith('.github/') || path.startsWith('scripts/ci/')) {
			reasons.push(`${shown(path)}: CI code, no E2E job unless the E2E trailer names it`);
		} else if (manifest && versionOnly(path, before(path), after(path), workspaces)) {
			reasons.push(`${shown(path)}: changes only versions, no E2E job`);
		} else if (ws) {
			const hit = all.filter((job) => closures[job].has(ws));
			if (hit.length) {
				const which = hit.length === all.length ? 'every E2E job' : hit.join(', ');
				reasons.push(`${shown(path)}: in ${shown(workspaces.get(ws).name)}, which ${which} runs`);
				for (const job of hit) jobs.add(job);
			} else {
				reasons.push(`${shown(path)}: in ${shown(workspaces.get(ws).name)}, which no E2E job declares, so every job`);
				for (const job of all) jobs.add(job);
			}
		} else {
			reasons.push(`${shown(path)}: shared or unmapped path, so every job`);
			for (const job of all) jobs.add(job);
		}
	}
	return { jobs: all.filter((job) => jobs.has(job)), reasons };
}

function git(...args) {
	return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 });
}

/** A file's text at `ref`, or null when the path isn't there. */
function show(ref, path) {
	try {
		return execFileSync('git', ['show', `${ref}:${path}`], {
			encoding: 'utf8',
			maxBuffer: 1 << 30,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
	} catch (e) {
		// Only a missing path is null; any other failure is an error.
		const exists = execFileSync('git', ['ls-tree', '--name-only', ref, '--', path], { encoding: 'utf8' });
		if (exists.trim() === '') return null;
		throw e;
	}
}

/**
 * The lines at `ref`, under `dirs`, that name a workspace package, as [path,
 * text] pairs. Manifests and docs are left out: package.json dependencies are
 * read separately, and docs import nothing.
 */
function sourceLines(ref, dirs, pattern = 'aws-cdk-blocks') {
	const args = ['grep', '-I', '--null', '-E', '-e', pattern, ref, '--', ...dirs];
	for (const skip of ['package.json', 'package-lock.json', '*.md']) args.push(`:(exclude,glob)**/${skip}`);
	let out;
	try {
		out = git(...args);
	} catch (e) {
		// git grep exits 1 when nothing matches.
		if (e.status === 1 && !e.stderr?.length) return [];
		throw e;
	}
	const prefix = `${ref}:`;
	return out
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const i = line.indexOf('\0');
			const path = line.slice(0, i);
			return [path.startsWith(prefix) ? path.slice(prefix.length) : path, line.slice(i + 1)];
		});
}

/**
 * The workspaces (with dependencies from both refs), imports and test imports
 * at `head` and `base`. The E2E jobs test the PR merged into the base, so an
 * app that starts using a package on the base after the PR branched still
 * selects its job.
 */
export function graphFor(base, head) {
	const workspacesAt = (ref) => {
		const rootJson = show(ref, 'package.json');
		if (rootJson === null) throw new Error(`no package.json at ${ref}`);
		return readWorkspaces(
			rootJson,
			(path) => show(ref, path),
			(dir) =>
				git('ls-tree', '-d', '--name-only', `${ref}:${dir}`)
					.split('\n')
					.filter(Boolean)
					.map((name) => `${dir}/${name}`),
		);
	};
	const workspaces = workspacesAt(head);
	const onBase = workspacesAt(base);
	for (const [dir, pkg] of workspaces) {
		const old = onBase.get(dir);
		if (!old) continue;
		const merged = { ...pkg };
		for (const field of DEP_FIELDS) merged[field] = { ...old[field], ...pkg[field] };
		workspaces.set(dir, merged);
	}
	const dirs = [...workspaces.keys()];
	const testPattern = '\\.test(\\.[cm]?[jt]sx?)?[\'"`]';
	return {
		workspaces,
		imports: importsOf([...sourceLines(head, dirs), ...sourceLines(base, dirs)]),
		testImports: testImportsOf([...sourceLines(head, dirs, testPattern), ...sourceLines(base, dirs, testPattern)]),
	};
}

/** The jobs and reasons for the diff from the merge base of `base` and `head` to `head`. */
export function selectForRefs(base, head = 'HEAD') {
	const mergeBase = git('merge-base', base, head).trim();
	// --no-renames lists both sides of a rename, so moving a file out of a
	// package counts for that package.
	const files = git('diff', '--name-only', '--no-renames', '-z', `${mergeBase}..${head}`)
		.split('\0')
		.filter(Boolean);
	return selectJobs(files, {
		...graphFor(base, head),
		before: (path) => show(mergeBase, path),
		after: (path) => show(head, path),
	});
}

// Run as a script (also through a symlinked path), not when imported.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	const [base, head] = process.argv.slice(2);
	if (!base) {
		console.error('Usage: node scripts/ci/e2e-paths.mjs <base-ref> [<head-ref>]');
		process.exit(2);
	}
	let selection;
	try {
		selection = selectForRefs(base, head);
	} catch (e) {
		// Quoted: the message can quote the PR's own files.
		console.error(`e2e-paths.mjs failed: ${JSON.stringify(String(e?.stack ?? e))}`);
		process.exit(1);
	}
	const { jobs, reasons } = selection;
	const limit = 200;
	for (const reason of reasons.slice(0, limit)) console.error(reason);
	if (reasons.length > limit) console.error(`... and ${reasons.length - limit} more files`);
	// e2e-selection.sh reads only this line, and runs every job without it.
	console.log(`jobs:${jobs.map((job) => ` ${job}`).join('')}`);
}
