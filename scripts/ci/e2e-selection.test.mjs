// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for scripts/ci/e2e-selection.sh and the file-to-job mapping it
// calls (scripts/ci/e2e-paths.mjs), run against throwaway git repos, plus a
// check that every E2E job in the PR workflows (_pr-workflows.mjs) is wired to
// its output.
//
// Run: node --test scripts/ci/e2e-selection.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { PR_WORKFLOWS } from './_pr-workflows.mjs';

import { graphFor, JOB_ROOTS, jobClosures, readWorkspaces } from './e2e-paths.mjs';

const SCRIPT = fileURLToPath(new URL('./e2e-selection.sh', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const ALL = [
	'compute-smoke',
	'hosting',
	'production',
	'sandbox',
	'sandbox-vpc',
	'supabase',
	'telemetry',
	'templates',
	'templates-windows',
];

// The E2E jobs that are required checks.
const REQUIRED = ['production', 'sandbox', 'templates', 'templates-windows'];

// Isolated from the user's git config (hooks, signing, default branch).
const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_AUTHOR_NAME: 'test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'test',
	GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd, ...args) {
	const r = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

/**
 * A repo whose origin/main has one commit, with a PR head commit on top that
 * adds `files` and has the commit message `message`. origin/main holds a
 * small monorepo (MONOREPO), and `base` maps more paths to their contents
 * there. `head` maps paths to their contents in the head commit, for changes
 * to files that already exist, and the head commit deletes `remove`.
 * `mainAfter` maps paths to their contents in a commit that origin/main gets
 * after the PR branched.
 */
function repo(files, message = 'change', base = {}, head = {}, remove = [], mainAfter = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'e2e-selection-'));
	git(dir, 'init', '-q', '-b', 'main');
	writeFileSync(join(dir, 'README.md'), 'base\n');
	for (const [file, content] of Object.entries({ ...MONOREPO, ...base })) {
		mkdirSync(join(dir, file, '..'), { recursive: true });
		writeFileSync(join(dir, file), content);
	}
	git(dir, 'add', '.');
	git(dir, 'commit', '-q', '-m', 'base');
	git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	for (const file of files) {
		mkdirSync(join(dir, file, '..'), { recursive: true });
		writeFileSync(join(dir, file), `${file}\n`);
	}
	for (const [file, content] of Object.entries(head)) {
		mkdirSync(join(dir, file, '..'), { recursive: true });
		writeFileSync(join(dir, file), content);
	}
	for (const file of remove) git(dir, 'rm', '-q', '--', file);
	writeFileSync(join(dir, '.msg'), message);
	git(dir, 'add', '-A', '--', ':!.msg');
	git(dir, 'commit', '-q', '-F', '.msg');
	if (Object.keys(mainAfter).length) {
		git(dir, 'checkout', '-q', '--detach', 'refs/remotes/origin/main');
		for (const [file, content] of Object.entries(mainAfter)) {
			mkdirSync(join(dir, file, '..'), { recursive: true });
			writeFileSync(join(dir, file), content);
		}
		git(dir, 'add', '-A', '--', ':!.msg');
		git(dir, 'commit', '-q', '-m', 'later on main');
		git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
		git(dir, 'checkout', '-q', 'main');
	}
	return dir;
}

function select(dir, script = SCRIPT) {
	const output = join(dir, '.output');
	writeFileSync(output, '');
	const r = spawnSync('bash', [script, 'origin/main'], {
		cwd: dir,
		env: { ...GIT_ENV, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, '.summary'), E2E_ACCOUNT: '1' },
		encoding: 'utf8',
	});
	const out = Object.fromEntries(
		readFileSync(output, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => {
				const i = line.indexOf('=');
				return [line.slice(0, i), JSON.parse(line.slice(i + 1))];
			}),
	);
	const summaryFile = join(dir, '.summary');
	const summary = existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '';
	return { status: r.status, stdout: r.stdout, stderr: r.stderr, summary, ...out };
}

/**
 * Each top-level job of a workflow file's text, by id, from its `  id:` line
 * (a trailing comment allowed) to the next one.
 */
function jobsOf(yml) {
	return Object.fromEntries(
		yml
			.split(/^(?=  [A-Za-z_][\w-]*:[ \t]*(?:#.*)?$)/m)
			.slice(1)
			.map((block) => [block.slice(2, block.indexOf(':')), block]),
	);
}

/**
 * Every job in the workflow files under `dir` that runs `cdk deploy` on the
 * BlocksTestVpc stack in a `run:` step, with its job-level concurrency group.
 * The files are parsed as YAML, so quoting, comments and block scalars are
 * read the way GitHub reads them. In a script, shell comment lines are
 * dropped, then line continuations are joined. A group's
 * `needs.<job>.outputs.` is written `needs.*.outputs.`, so two jobs that read
 * the same slot output from different jobs compare equal. It reads `run:`
 * steps only: a deploy inside a composite action or a called reusable
 * workflow is not seen.
 */
function testVpcDeployers(dir) {
	const found = [];
	for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
		const workflow = parse(readFileSync(join(dir, file), 'utf8')) ?? {};
		for (const [job, def] of Object.entries(workflow.jobs ?? {})) {
			const deploys = (def?.steps ?? []).some((step) => {
				if (typeof step?.run !== 'string') return false;
				const script = step.run
					.replace(/\r\n/g, '\n')
					.split('\n')
					.filter((line) => !line.trim().startsWith('#'))
					.join('\n')
					.replace(/\\\n[ \t]*/g, ' ');
				return /\bcdk deploy\b[^\n]*(?<![\w-])BlocksTestVpc(?![\w-])/.test(script);
			});
			if (!deploys) continue;
			const { concurrency } = def;
			const raw = typeof concurrency === 'string' ? concurrency : concurrency?.group;
			const group = typeof raw === 'string' ? raw.replace(/needs\.[\w-]+\.outputs\./g, 'needs.*.outputs.') : null;
			found.push({ job: `${file} ${job}`, group });
		}
	}
	return found;
}

/** Fails unless every BlocksTestVpc deployer has a concurrency group, and they all share one. */
function assertOneTestVpcGroup(deployers) {
	const message =
		'Every job that deploys BlocksTestVpc must share one concurrency group: AWS allows one private-DNS ' +
		'interface endpoint per service per VPC, so two of them at once fail a deploy. Deployers: ' +
		JSON.stringify(deployers);
	assert.ok(
		deployers.every((d) => d.group),
		message,
	);
	assert.equal(new Set(deployers.map((d) => d.group)).size, 1, message);
}

const SOURCE = ['packages/core/src/a.ts'];
const CI_ONLY = ['.github/workflows/x.yml'];

/** The root and test-apps/vpc-smoke package.json files, with the app's sandbox script. */
function vpcSmoke(sandboxScript, rootScript = 'cd test-apps/vpc-smoke && npm run test:e2e:sandbox') {
	return {
		'package.json': JSON.stringify({
			...JSON.parse(MONOREPO['package.json']),
			scripts: { 'test:e2e:sandbox:vpc': rootScript },
		}),
		'test-apps/vpc-smoke/package.json': JSON.stringify({
			...JSON.parse(MONOREPO['test-apps/vpc-smoke/package.json']),
			scripts: { 'test:e2e:sandbox': sandboxScript },
		}),
	};
}
/**
 * The files of a small monorepo shaped like this one: a root package.json
 * with workspaces, and a package.json per workspace. `deps` maps a workspace
 * directory to the names it depends on.
 */
function monorepo(deps) {
	const nameOf = (dir) =>
		dir === 'packages/blocks'
			? 'aws-cdk-blocks'
			: dir.startsWith('packages/')
				? `@aws-cdk-blocks/${dir.split('/')[1]}`
				: dir.replaceAll('/', '-');
	const json = (value) => `${JSON.stringify(value, null, '\t')}\n`;
	const files = { 'package.json': json({ name: 'root', private: true, workspaces: Object.keys(deps) }) };
	for (const [dir, list] of Object.entries(deps)) {
		files[`${dir}/package.json`] = json({
			name: nameOf(dir),
			version: '1.0.0',
			dependencies: Object.fromEntries(list.map((dep) => [dep, '^1.0.0'])),
		});
	}
	return files;
}

const BB = (name) => `@aws-cdk-blocks/${name}`;
const HOSTING_APPS = [
	'hosting-spa',
	'hosting-ssr',
	'hosting-ssr-nuxt',
	'hosting-ssr-astro',
	'hosting-ssr-astro-default404',
	'hosting-ssr-sveltekit',
	'hosting-preview',
];
const MONOREPO_DEPS = {
	'packages/hosting': [],
	'packages/pipeline': [BB('hosting')],
	'packages/core': [BB('hosting'), BB('pipeline')],
	'packages/bb-logger': [BB('core')],
	'packages/bb-kv-store': [BB('bb-logger'), BB('core')],
	'packages/bb-database': [BB('bb-logger'), BB('core')],
	'packages/blocks': [BB('core'), BB('hosting'), BB('bb-logger'), BB('bb-kv-store'), BB('bb-database')],
	'packages/create-blocks-app': ['aws-cdk-blocks', BB('hosting')],
	'packages/admin-ui': [BB('bb-kv-store')],
	'test-apps/comprehensive': ['aws-cdk-blocks', BB('bb-kv-store')],
	'test-apps/comprehensive/cdk-blocks': ['aws-cdk-blocks'],
	'test-apps/compute-smoke': [],
	'test-apps/compute-smoke/cdk-blocks': ['aws-cdk-blocks'],
	'test-apps/vpc-smoke': ['aws-cdk-blocks'],
	...Object.fromEntries(
		HOSTING_APPS.flatMap((app) => [
			[`test-apps/${app}`, ['aws-cdk-blocks']],
			[`test-apps/${app}/cdk-blocks`, ['aws-cdk-blocks']],
		]),
	),
	'test-apps/telemetry': ['aws-cdk-blocks'],
	'test-apps/native-bindings': ['aws-cdk-blocks'],
};
const MONOREPO = monorepo(MONOREPO_DEPS);

const VPC_OFF = vpcSmoke("echo 'No VPC-dependent BBs on main yet \u2014 skipping' && exit 0");
const WITHOUT_VPC = ALL.filter((job) => job !== 'sandbox-vpc');

describe('e2e-selection.sh', () => {
	it('runs every job for a source change without a trailer', () => {
		const r = select(repo(SOURCE));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ALL);
		assert.deepEqual(r.blocked, []);
		assert.deepEqual(r.run, ALL);
	});

	it('runs every job for a directory under test-apps/ that is no workspace', () => {
		assert.deepEqual(select(repo(['test-apps/x/a.ts'])).e2e, ALL);
	});

	it('runs nothing for a CI-only change without a trailer', () => {
		const r = select(repo(CI_ONLY));
		assert.equal(r.status, 0);
		assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
	});

	it('runs the trailer subset on a CI-only change', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox, hosting\n'));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ['hosting', 'sandbox']);
		assert.deepEqual(r.blocked, []);
		assert.deepEqual(r.run, ['hosting', 'sandbox']);
	});

	it('blocks the jobs a subset leaves out on a source change', () => {
		const r = select(repo(SOURCE, 'src\n\nE2E: sandbox\n'));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ['sandbox']);
		assert.deepEqual(
			r.blocked,
			ALL.filter((job) => job !== 'sandbox'),
		);
		assert.deepEqual(r.run, ALL);
		assert.match(r.stdout, /::error::The E2E trailer leaves out/);
	});

	it('runs every job for E2E: all', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: all\n'));
		assert.deepEqual(r.e2e, ALL);
		assert.deepEqual(r.blocked, []);
	});

	it('ignores case and duplicates, and combines several trailers', () => {
		const r = select(repo(CI_ONLY, 'ci\n\ne2e: Sandbox,SANDBOX\nE2E: hosting\n'));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ['hosting', 'sandbox']);
	});

	it('joins a value folded onto the next line', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox,\n  hosting\n'));
		assert.deepEqual(r.e2e, ['hosting', 'sandbox']);
	});

	it('ignores an E2E: line that is not in the trailer block', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox\n\nnot a trailer block\n'));
		assert.deepEqual(r.e2e, []);
	});

	it('blocks every job for an unknown name on a source change, without failing', () => {
		const r = select(repo(SOURCE, 'src\n\nE2E: sandbox, sandbx\n'));
		assert.equal(r.status, 0);
		assert.match(r.stdout, /::error::Unknown E2E job 'sandbx'/);
		assert.deepEqual(r.e2e, []);
		assert.deepEqual(r.blocked, ALL);
		assert.deepEqual(r.run, ALL);
	});

	it('fails for an unknown name on a CI-only change', () => {
		const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbx\n'));
		assert.equal(r.status, 1);
		assert.match(r.stdout, /::error::Unknown E2E job 'sandbx'/);
	});

	for (const value of ['*', '$(id)', '`id`', 'sandbox;id', '::add-mask::x', '"]']) {
		it(`rejects ${value} as an unknown name`, () => {
			const r = select(repo(SOURCE, `src\n\nE2E: ${value}\n`));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, []);
			assert.deepEqual(r.blocked, ALL);
		});
	}

	describe('while the VPC smoke suite is switched off', () => {
		it('leaves sandbox-vpc out of a source change, without blocking it', () => {
			const r = select(repo(SOURCE, 'src', VPC_OFF));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, WITHOUT_VPC);
			assert.deepEqual(r.blocked, []);
			assert.deepEqual(r.run, WITHOUT_VPC);
			assert.match(r.stdout, /E2E VPC Smoke is left out/);
		});

		it('leaves it out of E2E: all', () => {
			const r = select(repo(CI_ONLY, 'ci\n\nE2E: all\n', VPC_OFF));
			assert.deepEqual(r.e2e, WITHOUT_VPC);
			assert.deepEqual(r.blocked, []);
		});

		it('runs nothing for E2E: sandbox-vpc, without failing', () => {
			const r = select(repo(CI_ONLY, 'ci\n\nE2E: sandbox-vpc\n', VPC_OFF));
			assert.equal(r.status, 0);
			assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
		});

		it('says nothing when sandbox-vpc would not have run anyway', () => {
			const r = select(repo(CI_ONLY, 'ci', VPC_OFF));
			assert.deepEqual([r.e2e, r.blocked, r.run], [[], [], []]);
			assert.doesNotMatch(r.stdout, /E2E VPC Smoke is left out/);
			assert.doesNotMatch(r.summary, /E2E VPC Smoke is left out/);
		});

		it('flags the skip as a warning annotation and in the step summary', () => {
			const r = select(repo(SOURCE, 'src', VPC_OFF));
			assert.match(r.stdout, /^::warning::E2E VPC Smoke is left out: .*issues\/987/m);
			assert.match(r.summary, /^E2E VPC Smoke is left out: .*issues\/987/m);
		});

		it('still blocks the other jobs a subset leaves out', () => {
			const r = select(repo(SOURCE, 'src\n\nE2E: sandbox\n', VPC_OFF));
			assert.deepEqual(r.e2e, ['sandbox']);
			assert.deepEqual(
				r.blocked,
				WITHOUT_VPC.filter((job) => job !== 'sandbox'),
			);
		});
	});

	for (const [what, files] of [
		['the app script runs tests', vpcSmoke('BLOCKS_TEST_ENV=sandbox tsx -C browser test/vpc-smoke.test.ts')],
		['the app script echoes and then runs tests', vpcSmoke("echo 'deploying' && tsx test/vpc-smoke.test.ts")],
		[
			'the root script no longer runs the app script',
			vpcSmoke("echo 'skipping' && exit 0", 'cd test-apps/vpc-smoke && tsx test/vpc-smoke.test.ts'),
		],
		['the app package.json is missing', { 'package.json': VPC_OFF['package.json'] }],
		['the app package.json is not JSON', { ...VPC_OFF, 'test-apps/vpc-smoke/package.json': '{' }],
		[
			'the app script has a post hook',
			{
				...VPC_OFF,
				'test-apps/vpc-smoke/package.json': JSON.stringify({
					...JSON.parse(MONOREPO['test-apps/vpc-smoke/package.json']),
					scripts: { 'test:e2e:sandbox': "echo 'skipping' && exit 0", 'posttest:e2e:sandbox': 'tsx t.ts' },
				}),
			},
		],
		[
			'the root script has a pre hook',
			{
				...VPC_OFF,
				'package.json': JSON.stringify({
					...JSON.parse(MONOREPO['package.json']),
					scripts: {
						'pretest:e2e:sandbox:vpc': 'tsx t.ts',
						'test:e2e:sandbox:vpc': 'cd test-apps/vpc-smoke && npm run test:e2e:sandbox',
					},
				}),
			},
		],
	]) {
		it(`runs sandbox-vpc when ${what}`, () => {
			const r = select(repo(SOURCE, 'src', files));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, ALL);
			assert.doesNotMatch(r.stdout, /E2E VPC Smoke is left out/);
		});
	}

	describe('in a monorepo', () => {
		// A package's top-level *.md files ship in the docs the docs CLI reads
		// (scripts/gen-block-docs.mjs), and E2E Templates runs that CLI.
		for (const file of ['README.md', 'API.md', 'IMPORTS.md', 'DESIGN.md', 'CHANGELOG.md']) {
			it(`runs only the template jobs for a ${file}-only change under packages/`, () => {
				const r = select(repo([`packages/bb-kv-store/${file}`], 'docs'));
				assert.equal(r.status, 0);
				assert.deepEqual([r.e2e, r.blocked, r.run], [TEMPLATE_JOBS, [], TEMPLATE_JOBS]);
			});
		}

		const KV = JSON.parse(MONOREPO['packages/bb-kv-store/package.json']);
		const UMBRELLA = JSON.parse(MONOREPO['packages/blocks/package.json']);
		const json = (value) => `${JSON.stringify(value, null, '\t')}\n`;
		const lock = (extra = {}, version = '1.0.0') =>
			json({
				name: 'root',
				lockfileVersion: 3,
				requires: true,
				packages: {
					'': { name: 'root', workspaces: Object.keys(MONOREPO_DEPS) },
					'node_modules/@aws-cdk-blocks/bb-kv-store': { resolved: 'packages/bb-kv-store', link: true },
					'packages/bb-kv-store': { name: KV.name, version, dependencies: KV.dependencies },
					'packages/blocks': {
						name: 'aws-cdk-blocks',
						version,
						dependencies: { ...UMBRELLA.dependencies, [KV.name]: `^${version}` },
					},
					...extra,
				},
			});
		const LOCK = { 'package-lock.json': lock() };
		const APP = ['sandbox', 'production'];
		const TEMPLATES = ['telemetry', 'templates', 'templates-windows'];
		const TEMPLATE_JOBS = ['templates', 'templates-windows'];
		const ALL_BUT_SUPABASE = ALL.filter((job) => job !== 'supabase');

		// [what, changed files, jobs, base files, head files]
		for (const [what, files, jobs, base = {}, head = {}] of [
			['docs at the root and in docs/', ['AGENTS.md', 'docs/guides/x.md', 'tasks/t.md'], []],
			['a package CHANGELOG', ['packages/core/CHANGELOG.md'], TEMPLATE_JOBS],
			['the umbrella README, whose catalog the bare docs listing reads', ['packages/blocks/README.md'], TEMPLATES],
			['repo-level docs and a changeset', ['README.md', 'docs/a.md', '.changeset/b.md'], []],
			['a changeset and the changeset config', ['.changeset/x.md', '.changeset/config.json'], []],
			['the native SDKs', ['native/swift/Sources/x.swift', 'native/kotlin/x.kt'], []],
			['CI code', ['.github/actions/x/action.yml', 'scripts/ci/x.mjs'], []],
			['a build or publish script', ['scripts/publish/x.ts'], ALL],
			['a build script', ['scripts/generate-version.mjs'], ALL],
			[
				'repo checks',
				['scripts/sink-guards/sinks.mjs', 'scripts/check-test-scripts.mjs', 'scripts/dot-folder-guard.ts', 'scripts/lint-deps.ts', 'scripts/chmod-bins.test.mjs'],
				[],
			],
			['package unit tests', ['packages/core/src/a.test.ts', 'packages/bb-kv-store/test/b.test.mjs'], []],
			['bb-database E2E tests', ['packages/bb-database/src/e2e/a.test.ts'], ALL],
			['a template test', ['packages/create-blocks-app/templates/x/test/a.test.ts'], TEMPLATES],
			['a test in another package\'s templates', ['packages/admin-ui/templates/x/a.test.ts'], ALL],
			['an app test', ['test-apps/hosting-spa/test/a.test.ts'], ['hosting']],
			['a package test helper', ['packages/core/src/test-utils.ts'], ALL],
			[
				'a version-only bump of a package and of a range on it',
				[],
				[],
				{},
				{
					'packages/bb-kv-store/package.json': json({ ...KV, version: '1.0.1' }),
					'packages/blocks/package.json': json({
						...UMBRELLA,
						version: '1.0.1',
						dependencies: { ...UMBRELLA.dependencies, [KV.name]: '^1.0.1' },
					}),
				},
			],
			['a version-only lockfile bump', [], [], LOCK, { 'package-lock.json': lock({}, '1.0.1') }],
			[
				'a lockfile that adds a package',
				[],
				ALL,
				LOCK,
				{ 'package-lock.json': lock({ 'node_modules/left-pad': { version: '1.3.0' } }) },
			],
			['a lockfile that is no JSON', [], ALL, LOCK, { 'package-lock.json': '{' }],
			[
				'a lockfile that bumps a dependency from the registry',
				[],
				ALL,
				{ 'package-lock.json': lock({ 'node_modules/left-pad': { version: '1.3.0' } }) },
				{ 'package-lock.json': lock({ 'node_modules/left-pad': { version: '1.3.1' } }) },
			],
			[
				'a range on a workspace package that is no longer a version',
				[],
				TEMPLATES,
				{},
				{
					'packages/create-blocks-app/package.json': json({
						...JSON.parse(MONOREPO['packages/create-blocks-app/package.json']),
						dependencies: { 'aws-cdk-blocks': '*', [BB('hosting')]: '^1.0.0' },
					}),
				},
			],
			[
				'a range on a workspace package with another operator',
				[],
				TEMPLATES,
				{},
				{
					'packages/create-blocks-app/package.json': json({
						...JSON.parse(MONOREPO['packages/create-blocks-app/package.json']),
						dependencies: { 'aws-cdk-blocks': '~1.0.0', [BB('hosting')]: '^1.0.0' },
					}),
				},
			],
			[
				'a package.json that adds a dependency',
				[],
				ALL_BUT_SUPABASE,
				{},
				{ 'packages/bb-kv-store/package.json': json({ ...KV, dependencies: { ...KV.dependencies, x: '1' } }) },
			],
			['the root config', ['tsconfig.base.json', 'biome.json', '.nvmrc'], ALL],
			['a package with dependents in every app', ['packages/core/src/a.ts'], ALL],
			['a package bb-database does not use', ['packages/bb-kv-store/src/a.ts'], ALL_BUT_SUPABASE],
			['a package only the templates and telemetry use', ['packages/create-blocks-app/src/a.ts'], TEMPLATES],
			['a template README', ['packages/create-blocks-app/templates/x/README.md'], TEMPLATES],
			['a package fixture *.md', ['packages/bb-database/test-fixtures/x.md'], ['supabase', ...ALL_BUT_SUPABASE]],
			['the comprehensive app', ['test-apps/comprehensive/test/a.ts', 'test-apps/comprehensive/cdk-blocks/b.ts'], APP],
			['a knowledge base document in a test app', ['test-apps/comprehensive/cdk-blocks/knowledge/x.md'], APP],
			['a hosting app', ['test-apps/hosting-ssr/app/page.tsx'], ['hosting']],
			['the compute app', ['test-apps/compute-smoke/test/a.ts'], ['compute-smoke']],
			['the telemetry app', ['test-apps/telemetry/test/a.ts'], ['telemetry']],
			['a workspace no job uses', ['packages/admin-ui/src/a.ts'], ALL],
			['a directory under packages/ that is no workspace', ['packages/foundations/src/a.ts'], ALL],
			[
				'a package docs change and an app change',
				['packages/core/README.md', 'test-apps/hosting-spa/a.ts'],
				['hosting', ...TEMPLATE_JOBS],
			],
			[
				'a package an app imports without declaring it',
				['packages/create-blocks-app/src/a.ts'],
				[...APP, ...TEMPLATES],
				{ 'test-apps/comprehensive/test/x.ts': "import { main } from '@aws-cdk-blocks/create-blocks-app/cli';\n" },
			],
			[
				'a package an app names only in a comment',
				['packages/create-blocks-app/src/a.ts'],
				TEMPLATES,
				{ 'test-apps/comprehensive/test/x.ts': "// see '@aws-cdk-blocks/create-blocks-app'\n" },
			],
		]) {
			it(`selects ${jobs.length === ALL.length ? 'every job' : jobs.length ? [...jobs].sort().join(', ') : 'nothing'} for ${what}`, () => {
				const r = select(repo(files, 'change', base, head));
				assert.equal(r.status, 0, r.stdout);
				assert.deepEqual(r.e2e, [...jobs].sort());
				assert.deepEqual(r.blocked, []);
			});
		}

		it('counts both sides of a rename', () => {
			const r = select(repo([], 'move', { 'packages/core/src/a.ts': 'x\n' }, { 'docs/a.md': 'x\n' }, ['packages/core/src/a.ts']));
			assert.deepEqual(r.e2e, ALL);
		});

		it('counts a deleted file for its workspace', () => {
			const r = select(repo([], 'delete', { 'test-apps/hosting-ssr/a.ts': 'x\n' }, {}, ['test-apps/hosting-ssr/a.ts']));
			assert.deepEqual(r.e2e, ['hosting']);
		});

		it('logs why each file selects what it does', () => {
			const r = select(repo(['packages/core/README.md', 'test-apps/hosting-spa/a.ts']));
			assert.match(r.stderr, /^"packages\/core\/README\.md": package docs, which the docs CLI reads, so templates, templates-windows$/m);
			assert.match(r.stderr, /^"test-apps\/hosting-spa\/a\.ts": in "test-apps-hosting-spa", which hosting runs$/m);
		});

		it('blocks the path-selected jobs a trailer leaves out', () => {
			const r = select(repo(['test-apps/hosting-ssr/a.ts'], 'app\n\nE2E: sandbox\n'));
			assert.deepEqual(r.e2e, ['sandbox']);
			assert.deepEqual(r.blocked, ['hosting']);
			assert.deepEqual(r.run, ['hosting', 'sandbox']);
		});

		for (const name of ['docs/a\n::error::x.md', '::stop-commands::t.md']) {
			it(`quotes the file name ${JSON.stringify(name)} in the log, so it cannot start a workflow command`, () => {
				const r = select(repo([name]));
				assert.deepEqual(r.e2e, []);
				assert.doesNotMatch(r.stderr, /^\s*::/m);
				assert.ok(r.stderr.includes(`${JSON.stringify(name)}: docs`), r.stderr);
			});
		}

		it('counts every workspace for a job whose apps name no dependency', () => {
			const bare = JSON.stringify({ name: 'test-apps-vpc-smoke' });
			const r = select(repo(['packages/bb-kv-store/src/a.ts'], 'change', { 'test-apps/vpc-smoke/package.json': bare }));
			assert.ok(r.e2e.includes('sandbox-vpc'), JSON.stringify(r.e2e));
		});

		it('counts a unit test file that other code imports for its workspace', () => {
			const base = { 'packages/bb-kv-store/src/index.ts': "export { helper } from './shared.test.js';\n" };
			const r = select(repo(['packages/bb-kv-store/src/shared.test.ts'], 'change', base));
			assert.deepEqual(r.e2e, ALL_BUT_SUPABASE);
		});

		// The E2E jobs test the PR merged into origin/main, so dependencies
		// main gained after the PR branched count too.
		const CBA = 'packages/create-blocks-app/src/a.ts';
		const COMPREHENSIVE = JSON.parse(MONOREPO['test-apps/comprehensive/package.json']);
		for (const [what, files, jobs, mainAfter] of [
			[
				'an import main added',
				[CBA],
				[...APP, ...TEMPLATES],
				{ 'test-apps/comprehensive/test/x.ts': "import '@aws-cdk-blocks/create-blocks-app';\n" },
			],
			[
				'a dependency main added',
				[CBA],
				[...APP, ...TEMPLATES],
				{
					'test-apps/comprehensive/package.json': json({
						...COMPREHENSIVE,
						dependencies: { ...COMPREHENSIVE.dependencies, [BB('create-blocks-app')]: '^1.0.0' },
					}),
				},
			],
			[
				'a test import main added',
				['packages/bb-kv-store/src/shared.test.ts'],
				ALL_BUT_SUPABASE,
				{ 'packages/bb-kv-store/src/index.ts': "export { helper } from './shared.test.js';\n" },
			],
		]) {
			it(`counts ${what} after the PR branched`, () => {
				assert.deepEqual(select(repo(files, 'change', {}, {}, [], mainAfter)).e2e, [...jobs].sort());
			});
		}

		it('counts a unit test file only for the module that is imported, not one of the same name', () => {
			const base = { 'test-apps/comprehensive/test/run.ts': "await import('./shared.test.js');\n" };
			const r = select(repo(['packages/bb-kv-store/src/shared.test.ts'], 'change', base));
			assert.deepEqual(r.e2e, []);
		});

		it('quotes package names and errors in the log', () => {
			const evil = JSON.stringify({ name: 'x\n::error::y' });
			const r = select(repo(['test-apps/hosting-spa/a.ts'], 'change', {}, { 'test-apps/hosting-spa/package.json': evil }));
			assert.doesNotMatch(r.stderr, /^\s*::/m);
			const bad = select(repo(['test-apps/hosting-spa/a.ts'], 'change', {}, { 'package.json': '{"a":\n::error::p' }));
			assert.deepEqual(bad.e2e, ALL);
			assert.doesNotMatch(bad.stderr, /^\s*::/m);
		});

		it('runs every job, with a warning, when the mapping prints no jobs line', () => {
			const dir = repo(['test-apps/hosting-ssr/a.ts']);
			// A stand-in mapper that exits 0 without printing anything.
			const fake = mkdtempSync(join(tmpdir(), 'e2e-selection-script-'));
			writeFileSync(join(fake, 'e2e-selection.sh'), readFileSync(SCRIPT, 'utf8'));
			writeFileSync(join(fake, 'e2e-paths.mjs'), '');
			const r = select(dir, join(fake, 'e2e-selection.sh'));
			assert.deepEqual(r.e2e, ALL);
			assert.match(r.stdout, /^::warning::Couldn't map this PR's changed files to E2E jobs/m);
		});

		it('runs every job, with a warning, when the files cannot be mapped', () => {
			const r = select(repo(['test-apps/hosting-ssr/a.ts'], 'change', {}, { 'package.json': '{' }));
			assert.equal(r.status, 0);
			assert.deepEqual(r.e2e, ALL);
			assert.match(r.stdout, /^::warning::Couldn't map this PR's changed files to E2E jobs/m);
		});
	});

	// A large diff once made `git diff | grep -q` die of SIGPIPE under
	// pipefail, which read as "no source change".
	it('detects a source change in a large diff', () => {
		const files = Array.from({ length: 3000 }, (_, i) => `packages/core/src/generated/some-long-file-name-${i}.ts`);
		const r = select(repo(files));
		assert.equal(r.status, 0);
		assert.deepEqual(r.e2e, ALL);
	});
});

describe('PR workflows', () => {
	const files = PR_WORKFLOWS.map((file) => {
		const yml = readFileSync(join(WORKFLOWS, file), 'utf8');
		return { file, parsed: parse(yml).jobs, jobs: jobsOf(yml) };
	});
	// Every job by id. An E2E job is in one file only (the first test checks);
	// the jobs that several files repeat are not E2E jobs.
	const parsed = Object.assign({}, ...files.map((f) => f.parsed));
	const jobs = Object.assign({}, ...files.map((f) => f.jobs));

	it('maps changed files to exactly the jobs the script knows', () => {
		const script = readFileSync(SCRIPT, 'utf8').match(/^all='([^']*)'$/m)[1].split(' ').sort();
		assert.deepEqual(script, ALL);
		assert.deepEqual(Object.keys(JOB_ROOTS).sort(), ALL);
	});

	it('names only workspaces of this repo as the jobs\' test apps and packages', () => {
		const root = fileURLToPath(new URL('../../', import.meta.url));
		const read = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null);
		const workspaces = readWorkspaces(read('package.json'), read, () => []);
		for (const [job, roots] of Object.entries(JOB_ROOTS))
			for (const dir of roots) assert.ok(workspaces.has(dir), `${dir} (E2E job ${job}) is not a workspace`);
	});

	// Most test apps declare few or none of the packages they use, so their
	// jobs are found through imports. If that stops working, a job's apps
	// reach only themselves and the mapper counts them as using everything
	// (see jobClosures); this checks it still finds the framework for real.
	it('finds the framework in every E2E job of this repo through its imports and dependencies', () => {
		const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
		const { workspaces, imports } = graphFor(head, head);
		const closures = jobClosures(workspaces, imports);
		for (const [job, closure] of Object.entries(closures)) {
			assert.ok(closure.has('packages/core'), `E2E job ${job} doesn't reach packages/core`);
			assert.ok(closure.size < workspaces.size, `E2E job ${job} only reaches its own apps`);
		}
	});

	it('lists every E2E Hosting app as a hosting test app', () => {
		const dirs = parsed['e2e-hosting'].strategy.matrix.include.map((leg) => leg['app-dir']);
		assert.ok(dirs.length > 0);
		assert.deepEqual([...new Set(dirs)].sort(), JOB_ROOTS.hosting.filter((dir) => !dir.endsWith('/cdk-blocks')).sort());
	});

	it('has one E2E job per name the script knows', () => {
		const e2eJobs = files
			.flatMap((f) => Object.keys(f.jobs))
			.filter((id) => id.startsWith('e2e-'))
			.map((id) => id.slice('e2e-'.length))
			.sort();
		assert.deepEqual(e2eJobs, ALL);
	});

	// An E2E job reads Detect Changes through `needs`, which only reaches a job
	// in its own workflow, so each PR workflow runs a copy. The copies must
	// stay the same, or the workflows would select different jobs.
	it('runs the same Detect Changes job in every PR workflow, and the selection nowhere else', () => {
		const selecting = readdirSync(WORKFLOWS)
			.filter((f) => /\.ya?ml$/.test(f))
			.filter((f) =>
				Object.values(parse(readFileSync(join(WORKFLOWS, f), 'utf8'))?.jobs ?? {}).some((job) =>
					(job?.steps ?? []).some((step) => String(step?.run ?? '').includes('scripts/ci/e2e-selection.sh')),
				),
			);
		assert.deepEqual(selecting.sort(), [...PR_WORKFLOWS].sort());
		const [first, ...rest] = files;
		assert.ok(first.parsed['detect-changes'], `${first.file} has no detect-changes job`);
		for (const { file, parsed: own } of rest) {
			assert.deepEqual(
				own['detect-changes'],
				first.parsed['detect-changes'],
				`${file}: detect-changes differs from ${first.file}`,
			);
		}
	});

	// While test-apps/vpc-smoke's tests are off, e2e-selection.sh skips E2E VPC
	// Smoke by reading the npm script the job runs, so the job must run its
	// tests through that script and nothing else. Once they are on, the job
	// deploys endpoints into BlocksTestVpc again, so it must then share one
	// concurrency group with every other job that deploys that VPC.
	it('runs the VPC smoke tests only through npm run test:e2e:sandbox:vpc while they are off, and in the shared VPC group once on', () => {
		// Ask the script, with the scripts of this repo's package.json files
		// (in the fixture's workspaces, so the change selects every job).
		const real = {};
		for (const file of ['package.json', 'test-apps/vpc-smoke/package.json']) {
			const path = fileURLToPath(new URL(`../../${file}`, import.meta.url));
			if (existsSync(path))
				real[file] = JSON.stringify({
					...JSON.parse(MONOREPO[file]),
					scripts: JSON.parse(readFileSync(path, 'utf8')).scripts,
				});
		}
		if (select(repo(SOURCE, 'src', real)).e2e.includes('sandbox-vpc')) {
			assertOneTestVpcGroup(testVpcDeployers(WORKFLOWS));
			return;
		}
		const job = jobs['e2e-sandbox-vpc'];
		const message =
			"e2e-selection.sh skips this job while test-apps/vpc-smoke's tests are switched off " +
			'(its test:e2e:sandbox script only echoes). Switch the tests on in that script ' +
			'(and see the concurrency note on the job), not in the job.';
		assert.match(job, /^ {6}- name: E2E VPC Smoke\n {8}run: npm run test:e2e:sandbox:vpc\n/m, message);
		const code = job.split('\n').filter((line) => !line.trim().startsWith('#'));
		assert.deepEqual(
			code.filter((line) => /vpc-smoke|test:e2e/.test(line)),
			['        run: npm run test:e2e:sandbox:vpc'],
			message,
		);
	});

	it('finds the jobs that deploy BlocksTestVpc, with their concurrency groups', () => {
		const deployers = testVpcDeployers(WORKFLOWS);
		assert.ok(
			deployers.some(
				(d) =>
					d.job === 'pr-e2e.yml e2e-sandbox-vpc' && d.group === 'blocks-test-vpc-${{ needs.*.outputs.e2e-index }}',
			),
			JSON.stringify(deployers),
		);
	});

	it('flags BlocksTestVpc deployers that use different or no concurrency groups', () => {
		const dir = mkdtempSync(join(tmpdir(), 'e2e-vpc-groups-'));
		const job = (id, concurrency, deploy) =>
			`  ${id}:\n    runs-on: ubuntu-latest\n${concurrency}    steps:\n      - run: cd test-infra && npx cdk deploy ${deploy} --require-approval never\n`;
		const group = (g) => `    concurrency:\n      group: ${g}\n      cancel-in-progress: false\n`;
		writeFileSync(
			join(dir, 'a.yml'),
			`on: push\njobs:\n${job('smoke', group('blocks-test-vpc-${{ needs.detect-changes.outputs.e2e-index }}'), 'BlocksTestVpc')}` +
				job('other-vpc', group('unrelated'), 'BlocksComputeTestVpc BlocksTestVpcEndpoints'),
		);
		writeFileSync(
			join(dir, 'b.yml'),
			`on: push\njobs:\n${job('same-slot', group('blocks-test-vpc-${{ needs.e2e-slot.outputs.e2e-index }}'), 'BlocksTestVpc')}`,
		);
		const same = testVpcDeployers(dir);
		assert.deepEqual(
			same.map((d) => d.job),
			['a.yml smoke', 'b.yml same-slot'],
		);
		assertOneTestVpcGroup(same);

		writeFileSync(
			join(dir, 'c.yml'),
			`on: push\njobs:\n${job('endpoints', group('blocks-test-vpc-endpoints-${{ needs.e2e-slot.outputs.e2e-index }}'), 'BlocksTestVpc')}`,
		);
		assert.throws(() => assertOneTestVpcGroup(testVpcDeployers(dir)), /share one concurrency group/);

		writeFileSync(join(dir, 'c.yml'), `on: push\njobs:\n${job('ungrouped', '', 'BlocksTestVpc')}`);
		assert.throws(() => assertOneTestVpcGroup(testVpcDeployers(dir)), /share one concurrency group/);

		// A deploy split over lines, a commented job id and concurrency line, a
		// quoted group and cancel-in-progress first are all read the same way.
		writeFileSync(
			join(dir, 'c.yml'),
			[
				'on: push',
				'jobs:',
				'  Split-Job: # the endpoints job',
				'    runs-on: ubuntu-latest',
				'    concurrency: # one per account',
				'      cancel-in-progress: false',
				"      group: 'blocks-test-vpc-endpoints-${{ needs.e2e-slot.outputs.e2e-index }}'",
				'    steps:',
				'      - run: |',
				'          cd test-infra && npx cdk deploy \\',
				'            BlocksTestVpc --require-approval never',
				'',
			].join('\n'),
		);
		assert.deepEqual(
			testVpcDeployers(dir).find((d) => d.job === 'c.yml Split-Job'),
			{ job: 'c.yml Split-Job', group: 'blocks-test-vpc-endpoints-${{ needs.*.outputs.e2e-index }}' },
		);
		assert.throws(() => assertOneTestVpcGroup(testVpcDeployers(dir)), /share one concurrency group/);

		writeFileSync(
			join(dir, 'c.yml'),
			`on: push\njobs:\n${job('quoted', group('"blocks-test-vpc-${{ needs.detect-changes.outputs.e2e-index }}"'), 'BlocksTestVpc')}`,
		);
		assertOneTestVpcGroup(testVpcDeployers(dir));

		// A `#` inside a block-scalar script doesn't hide the deploy after it;
		// a trailing YAML comment is not part of the command; a flow mapping
		// gives its group, or none; a blank line ends a continuation; a shell
		// comment line between a continuation's parts is not a deploy.
		writeFileSync(
			join(dir, 'c.yml'),
			[
				'on: push',
				'jobs:',
				'  hashed:',
				'    concurrency: { cancel-in-progress: false }',
				'    steps:',
				'      - run: |',
				'          echo "step # 1" && npx cdk deploy BlocksTestVpc',
				'  flow:',
				"    concurrency: { group: 'blocks-test-vpc-${{ needs.e2e-slot.outputs.e2e-index }}', cancel-in-progress: false }",
				'    steps:',
				'      - run: npx cdk deploy BlocksTestVpc',
				'  commented:',
				'    steps:',
				'      - run: npx cdk deploy BlocksComputeTestVpc # not BlocksTestVpc',
				'  not-a-deploy:',
				'    steps:',
				'      - run: |',
				'          npx cdk deploy \\',
				'',
				'          echo BlocksTestVpc',
				'  comment-between:',
				'    steps:',
				'      - run: |',
				'          npx cdk deploy \\',
				'          # BlocksTestVpc',
				'          OtherStack',
				'',
			].join('\n'),
		);
		const deployers = testVpcDeployers(dir).filter((d) => d.job.startsWith('c.yml'));
		assert.deepEqual(deployers, [
			{ job: 'c.yml hashed', group: null },
			{ job: 'c.yml flow', group: 'blocks-test-vpc-${{ needs.*.outputs.e2e-index }}' },
		]);
	});

	for (const name of ALL) {
		it(`starts e2e-${name} from the run output and fails it first when blocked`, () => {
			const job = jobs[`e2e-${name}`];
			const run = `contains(fromJSON(needs.detect-changes.outputs.e2e-run), '${name}')`;
			// The required ones also start when Detect Changes didn't succeed, and
			// check that first; required-checks.test.mjs covers their if: and guard.
			if (REQUIRED.includes(name)) assert.ok(parsed[`e2e-${name}`].if?.includes(run));
			else
				assert.equal(
					parsed[`e2e-${name}`].if,
					`${run} && github.event.pull_request.head.repo.full_name == github.repository`,
				);
			const steps = job
				.slice(job.indexOf('    steps:\n'))
				.replace(
					/^( {4}steps:\n)(?: {6}#.*\n)* {6}- name: Check that Detect Changes succeeded\n[\s\S]*?\n\n/,
					'$1',
				);
			assert.match(
				steps,
				new RegExp(
					`^    steps:\\n      - name: Check the E2E trailer\\n        if: contains\\(fromJSON\\(needs\\.detect-changes\\.outputs\\.e2e-blocked\\), '${name}'\\)\\n`,
				),
			);
		});
	}
});
