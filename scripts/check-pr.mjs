// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// What to run before opening a pull request: every gate of pr-checks.yml and
// changeset-check.yml that needs no AWS account, scoped to the files this branch
// changed against origin/main (committed, staged, unstaged and untracked).
//
//   npm run check:pr              build, static checks, unit tests, changeset guards
//   npm run check:pr -- --e2e     also the local end-to-end suite (several minutes)
//   npm run check:pr -- --list    print the plan and run nothing
//
// The static checks are the `npm run <name>` steps of the "Local Build and
// Checks" job. check-pr.test.mjs fails when that job gains one this list lacks.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readWorkspaces } from './ci/unit-test-shard.mjs';

const ROOT = resolve(import.meta.dirname, '..');

/** Root scripts the "Local Build and Checks" job runs, in its order. Advisory there, advisory here. */
export const ADVISORY_CHECKS = ['lint'];

/** Root scripts the "Local Build and Checks" job runs as blocking steps, in its order. */
export const STATIC_CHECKS = [
	'lint:deps',
	'check:test-scripts',
	'check:headers',
	'check:doc-paths',
	'check:casts',
	'check:jsdoc',
	'check:exports-consistency',
	'check:runtime-guard',
	'check:dot-folder',
	'check:data-ignored',
	'check:rename-traps',
	'check:client-user-agent',
	'check:packed-assets',
	'check:packed-links',
	'check:api',
];

/** Steps of that job this command leaves to CI, with the reason. */
export const CI_ONLY = {
	build: 'run first by this command, not as a static check',
	'publish:local': 'packs every package for the CI registry artifact; no check of its own',
};

/** Subcommands of scripts/changeset-guard.ts that changeset-check.yml runs. */
export const CHANGESET_GUARDS = ['validate-structure', 'verify-coverage', 'block-major', 'verify-umbrella'];

/** The workspace that holds the repo-wide invariant suites (conditional exports, mock/AWS parity, docs). */
export const INVARIANTS_WORKSPACE = 'packages/blocks';

const FIXES = {
	build: 'fix the TypeScript errors above',
	lint: 'npx biome lint --write <file> fixes most findings',
	'lint:deps': "declare the import in that package's package.json",
	'check:headers': 'node scripts/check-license-headers.mjs --fix',
	'check:api': 'npm run update:api, then commit the API.md changes if the API change is intended',
	'check:test-scripts': "make the workspace's test script select the file it names",
	'verify-coverage': 'npx changeset add, and name every changed published package',
	'verify-umbrella': 'add `aws-cdk-blocks: patch` to the changeset',
	'validate-structure': 'fix the changeset frontmatter it names',
	'block-major': 'use minor or patch; a major bump needs maintainer sign-off',
};

/**
 * The workspace a repo-relative file belongs to: the longest workspace path that
 * is a directory prefix of it, or `undefined`.
 */
export function workspaceOf(file, workspaces) {
	let best;
	for (const workspace of workspaces) {
		if (file.startsWith(`${workspace}/`) && (best === undefined || workspace.length > best.length)) best = workspace;
	}
	return best;
}

/**
 * The steps to run for a set of changed files.
 *
 * @param changedFiles repo-relative paths changed against origin/main
 * @param workspaces root workspace paths that have a `test` script
 * @param options `e2e` adds the local end-to-end suite
 * @returns ordered steps: `{ name, cmd, args, advisory? }`
 */
export function plan(changedFiles, workspaces, options = {}) {
	const npmRun = (name, extra = []) => ({ name, cmd: 'npm', args: ['run', '--silent', name, ...extra] });
	const steps = [npmRun('build')];
	for (const name of ADVISORY_CHECKS) steps.push({ ...npmRun(name), advisory: true });
	for (const name of STATIC_CHECKS) steps.push(npmRun(name));

	const touched = new Set(changedFiles.map((file) => workspaceOf(file, workspaces)).filter(Boolean));
	if (changedFiles.some((file) => file.startsWith('packages/')) && workspaces.includes(INVARIANTS_WORKSPACE)) {
		touched.add(INVARIANTS_WORKSPACE);
	}
	for (const workspace of workspaces) {
		if (touched.has(workspace)) {
			steps.push({ name: `test ${workspace}`, cmd: 'npm', args: ['run', 'test', '-w', workspace] });
		}
	}

	for (const guard of CHANGESET_GUARDS) {
		steps.push({
			name: guard,
			cmd: process.execPath,
			args: ['--experimental-strip-types', 'scripts/changeset-guard.ts', guard],
		});
	}
	if (options.e2e) steps.push(npmRun('test:e2e:local'));
	return steps;
}

function git(args) {
	return execFileSync('git', args, { cwd: ROOT, encoding: 'utf-8' }).trim();
}

function changedFiles() {
	const base = git(['merge-base', 'origin/main', 'HEAD']);
	const tracked = git(['diff', '--name-only', base]);
	const untracked = git(['ls-files', '--others', '--exclude-standard']);
	return [...new Set(`${tracked}\n${untracked}`.split('\n').filter(Boolean))].sort();
}

function testedWorkspaces() {
	return readWorkspaces(ROOT).filter((workspace) => {
		const pkg = JSON.parse(readFileSync(join(ROOT, workspace, 'package.json'), 'utf-8'));
		return typeof pkg.scripts?.test === 'string';
	});
}

function run(step) {
	const started = Date.now();
	const result = spawnSync(step.cmd, step.args, { cwd: ROOT, encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 });
	const seconds = Math.round((Date.now() - started) / 1000);
	const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
	return { ok: result.status === 0, seconds, output };
}

function tail(text, lines) {
	return text.trimEnd().split('\n').slice(-lines).join('\n');
}

/**
 * What to print for a failed step. A test run ends with a summary and the npm
 * error, hundreds of lines after the test that failed, so its failures are
 * pulled out by name: each failing leaf test of the TAP or spec output with the
 * lines that follow it, then the end of the output.
 *
 * @param output combined stdout and stderr of the step
 * @param tailLines how many closing lines to keep
 * @returns the text to show, unindented
 */
export function failureReport(output, tailLines) {
	const lines = output.trimEnd().split('\n');
	const failing = [];
	lines.forEach((line, i) => {
		if (!/^\s*(not ok \d+ - |✖ )/.test(line)) return;
		const indent = line.match(/^\s*/)[0].length;
		// A suite fails because a test inside it failed; keep the innermost ones.
		const hasFailingChild = lines
			.slice(Math.max(0, i - 400), i)
			.some((before) => /^\s*(not ok \d+ - |✖ )/.test(before) && before.match(/^\s*/)[0].length > indent);
		if (!hasFailingChild) failing.push(lines.slice(i, i + 25).join('\n'));
	});
	if (failing.length === 0) return tail(output, tailLines);
	const shown = failing.slice(0, 5);
	const more = failing.length > shown.length ? `\n… and ${failing.length - shown.length} more failing test(s)` : '';
	return `${shown.join('\n…\n')}${more}\n…\n${tail(output, 12)}`;
}

function main(argv) {
	const { values } = parseArgs({
		args: argv,
		options: { e2e: { type: 'boolean', default: false }, list: { type: 'boolean', default: false } },
	});
	const files = changedFiles();
	const steps = plan(files, testedWorkspaces(), { e2e: values.e2e });
	console.log(`check:pr: ${files.length} changed file(s) against origin/main, ${steps.length} step(s)`);
	if (values.list) {
		for (const step of steps) console.log(`  ${step.name}${step.advisory ? ' (advisory)' : ''}`);
		return 0;
	}

	const failed = [];
	for (const step of steps) {
		const { ok, seconds, output } = run(step);
		const mark = ok ? '✓' : step.advisory ? '!' : '✗';
		console.log(`${mark} ${step.name} (${seconds}s)`);
		if (ok) continue;
		console.log(failureReport(output, step.advisory ? 15 : 60).replace(/^/gm, '    '));
		if (FIXES[step.name]) console.log(`    fix: ${FIXES[step.name]}`);
		if (step.advisory) continue;
		failed.push(step.name);
		// Nothing after a broken build can be trusted: the tests run on dist/.
		if (step.name === 'build') break;
	}
	if (failed.length > 0) {
		console.log(`\ncheck:pr: FAILED: ${failed.join(', ')}`);
		return 1;
	}
	console.log('\ncheck:pr: every local gate passed. CI also runs the sandbox and production suites.');
	return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exit(main(process.argv.slice(2)));
}
