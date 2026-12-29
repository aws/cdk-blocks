// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Tests for the release wiring check (release-wiring.mjs): every internal
// dependency range and every template pin of a packed release must resolve to a
// version in that release. Runs offline; the collect() test packs real tarballs
// with `tar` into a temp registry.
// Run: node --test scripts/ci/release-wiring.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, satisfies, wiringProblems } from './release-wiring.mjs';

describe('satisfies', () => {
	const cases = [
		['1.0.1', '*', true],
		['1.0.1', '1.0.1', true],
		['1.0.1', '1.0.0', false],
		['1.2.3', '^1.0.0', true],
		['2.0.0', '^1.0.0', false],
		['0.9.0', '^1.0.0', false],
		['0.2.5', '^0.2.0', true],
		['0.3.0', '^0.2.0', false],
		['0.0.3', '^0.0.3', true],
		['0.0.4', '^0.0.3', false],
		['1.2.9', '~1.2.0', true],
		['1.3.0', '~1.2.0', false],
		['1.0.0-rc.2', '^1.0.0-rc.1', true],
		['1.0.0', '^1.0.0-rc.1', true],
		['1.0.0-rc.1', '^1.0.0-rc.2', false],
		['1.0.0-rc.2', '^1.0.0', false],
		['1.1.0-rc.1', '^1.0.0-rc.1', false],
		['1.0.0-rc.10', '1.0.0-rc.10', true],
		['1.0.0-rc.10', '^1.0.0-rc.9', true],
	];
	for (const [version, range, expected] of cases) {
		it(`${version} ${expected ? 'matches' : 'does not match'} ${range}`, () => {
			assert.equal(satisfies(version, range), expected);
		});
	}

	it('throws on a range form it does not check', () => {
		for (const range of ['>=1.0.0', '1.x', '1.0.0 - 2.0.0', '^1.0.0 || ^2.0.0', 'file:../x', 'workspace:*', 'latest']) {
			assert.throws(() => satisfies('1.0.0', range), /unsupported range/, range);
		}
	});
});

const release = new Map([
	['aws-cdk-blocks', '1.0.1'],
	['@aws-cdk-blocks/core', '1.0.1'],
	['@aws-cdk-blocks/hosting', '1.0.0'],
	['@aws-cdk-blocks/create-blocks-app', '1.0.1'],
]);
const privates = new Set(['foundations', 'bb-test-comprehensive']);
const manifest = (name, extra = {}) => ({ name, version: release.get(name), ...extra });
const goodPacked = () => [
	{ name: 'aws-cdk-blocks', version: '1.0.1', manifest: manifest('aws-cdk-blocks', { dependencies: { '@aws-cdk-blocks/core': '^1.0.1', zod: '^4.0.0' } }) },
	{ name: '@aws-cdk-blocks/core', version: '1.0.1', manifest: manifest('@aws-cdk-blocks/core', { devDependencies: { foundations: '0.1.0' } }) },
	{ name: '@aws-cdk-blocks/hosting', version: '1.0.0', manifest: manifest('@aws-cdk-blocks/hosting', { peerDependencies: { '@aws-cdk-blocks/core': '1.0.1' } }) },
	{
		name: '@aws-cdk-blocks/create-blocks-app',
		version: '1.0.1',
		manifest: manifest('@aws-cdk-blocks/create-blocks-app', { devDependencies: { 'aws-cdk-blocks': '^1.0.1', '@aws-cdk-blocks/hosting': '^1.0.0' } }),
	},
];
const goodTemplates = () => [
	{ where: 'templates/default/package.json', manifest: { dependencies: { 'aws-cdk-blocks': '*', '@aws-cdk-blocks/hosting': '*', react: '^19.0.0' } } },
	{ where: 'templates/sql/package.json', manifest: { devDependencies: { 'aws-cdk-blocks': '^1.0.0' } } },
];
const check = (over = {}) =>
	wiringProblems({ release, privates, packed: goodPacked(), templates: goodTemplates(), fixed: [['aws-cdk-blocks', '@aws-cdk-blocks/create-blocks-app']], ...over });

describe('wiringProblems', () => {
	it('finds nothing in a wired-up release', () => {
		assert.deepEqual(check(), []);
	});

	it('reports an internal dependency range this release does not match', () => {
		const packed = goodPacked();
		packed[0].manifest.dependencies['@aws-cdk-blocks/core'] = '^1.0.2';
		assert.deepEqual(check({ packed }), ['aws-cdk-blocks dependencies: @aws-cdk-blocks/core "^1.0.2" does not match 1.0.1, the version in this release']);
	});

	it('reports a peer range this release does not match', () => {
		const packed = goodPacked();
		packed[2].manifest.peerDependencies['@aws-cdk-blocks/core'] = '1.0.0';
		assert.equal(check({ packed }).length, 1);
	});

	it('reports a stamp range in create-blocks-app that this release does not match', () => {
		const packed = goodPacked();
		packed[3].manifest.devDependencies['aws-cdk-blocks'] = '^0.9.0';
		assert.match(check({ packed })[0], /create-blocks-app devDependencies: aws-cdk-blocks "\^0\.9\.0"/);
	});

	it('reports a dependency on a private workspace package, but not a devDependency', () => {
		const packed = goodPacked();
		packed[1].manifest.dependencies = { foundations: '0.1.0' };
		assert.deepEqual(check({ packed }), ['@aws-cdk-blocks/core dependencies: foundations is a private workspace package, npm will not have it']);
	});

	it('reports an unsupported range instead of passing it', () => {
		const packed = goodPacked();
		packed[0].manifest.dependencies['@aws-cdk-blocks/core'] = 'file:../core';
		assert.match(check({ packed })[0], /unsupported range "file:\.\.\/core"/);
	});

	it('reports a package with no tarball, a stale latest tag and a manifest of another version', () => {
		const packed = goodPacked();
		packed[1].manifest = null;
		packed[2].manifest.version = '0.9.0';
		const problems = check({ packed, latest: new Map([['aws-cdk-blocks', '1.0.0']]) });
		assert.deepEqual(problems, [
			"aws-cdk-blocks: the registry's latest is 1.0.0, not 1.0.1",
			'@aws-cdk-blocks/core@1.0.1: no packed tarball at this version in the registry',
			'@aws-cdk-blocks/hosting@1.0.0: the packed package.json says @aws-cdk-blocks/hosting@0.9.0',
		]);
	});

	it('reports a template pin this release does not match', () => {
		const templates = goodTemplates();
		templates[1].manifest.devDependencies['aws-cdk-blocks'] = '^2.0.0';
		assert.deepEqual(check({ templates }), ['templates/sql/package.json devDependencies: aws-cdk-blocks "^2.0.0" does not match 1.0.1, the version in this release']);
	});

	it('reports a template * that create-blocks-app has no range to stamp for', () => {
		const packed = goodPacked();
		delete packed[3].manifest.devDependencies['@aws-cdk-blocks/hosting'];
		assert.match(check({ packed })[0], /@aws-cdk-blocks\/hosting is "\*" but @aws-cdk-blocks\/create-blocks-app lists no devDependency range/);
	});

	it('reports a template package this release does not publish', () => {
		const templates = goodTemplates();
		templates[0].manifest.dependencies['@aws-cdk-blocks/bb-gone'] = '*';
		templates[0].manifest.dependencies.foundations = '0.1.0';
		assert.deepEqual(check({ templates }), [
			'templates/default/package.json dependencies: @aws-cdk-blocks/bb-gone is not a package this release publishes',
			'templates/default/package.json dependencies: foundations is not a package this release publishes',
		]);
	});

	it('reports a fixed group whose versions differ', () => {
		const changed = new Map(release);
		changed.set('@aws-cdk-blocks/create-blocks-app', '1.0.2');
		const packed = goodPacked();
		packed[3].version = '1.0.2';
		packed[3].manifest.version = '1.0.2';
		assert.deepEqual(wiringProblems({ release: changed, privates, packed, templates: goodTemplates(), fixed: [['aws-cdk-blocks', '@aws-cdk-blocks/create-blocks-app']] }), [
			'fixed group aws-cdk-blocks, @aws-cdk-blocks/create-blocks-app: versions differ (1.0.1, 1.0.2)',
		]);
	});
});

describe('collect', () => {
	it('reads the packed manifests and the templates out of the tarballs', () => {
		const root = mkdtempSync(join(tmpdir(), 'release-wiring-'));
		try {
			const write = (file, data) => {
				mkdirSync(join(file, '..'), { recursive: true });
				writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
			};
			write(join(root, 'package.json'), { workspaces: ['packages/cli', 'packages/core', 'apps/a'] });
			write(join(root, 'packages/cli/package.json'), { name: '@aws-cdk-blocks/create-blocks-app', version: '1.0.1' });
			write(join(root, 'packages/core/package.json'), { name: '@aws-cdk-blocks/core', version: '1.0.1' });
			write(join(root, 'apps/a/package.json'), { name: 'app-a', version: '0.1.0', private: true });
			write(join(root, '.changeset/config.json'), { fixed: [['x', 'y']] });

			const pack = (name, version, files) => {
				const stage = mkdtempSync(join(tmpdir(), 'release-wiring-stage-'));
				for (const [path, data] of Object.entries(files)) write(join(stage, 'package', path), data);
				const dir = join(root, 'dist-registry', 'registry', ...name.split('/'));
				mkdirSync(join(dir, '-'), { recursive: true });
				execFileSync('tar', ['-czf', join(dir, '-', `${name.split('/').pop()}-${version}.tgz`), '-C', stage, 'package']);
				write(join(dir, 'index.json'), { name, 'dist-tags': { latest: version } });
				rmSync(stage, { recursive: true, force: true });
			};
			pack('@aws-cdk-blocks/create-blocks-app', '1.0.1', {
				'package.json': { name: '@aws-cdk-blocks/create-blocks-app', version: '1.0.1', devDependencies: { '@aws-cdk-blocks/core': '^1.0.1' } },
				'templates/default/package.json': { dependencies: { '@aws-cdk-blocks/core': '*' } },
				'templates/amplify/cdk-blocks/package.json': { dependencies: { '@aws-cdk-blocks/core': '^1.0.0' } },
				'templates/default/README.md': '# x',
			});
			// core is not packed: collect() reports it with no manifest.

			const input = collect({ root, registryDir: join(root, 'dist-registry') });
			assert.deepEqual([...input.release], [['@aws-cdk-blocks/create-blocks-app', '1.0.1'], ['@aws-cdk-blocks/core', '1.0.1']]);
			assert.deepEqual([...input.privates], ['app-a']);
			assert.equal(input.packed[1].manifest, null);
			assert.equal(input.latest.get('@aws-cdk-blocks/create-blocks-app'), '1.0.1');
			assert.deepEqual(input.templates.map((t) => t.where).sort(), [
				'@aws-cdk-blocks/create-blocks-app templates/amplify/cdk-blocks/package.json',
				'@aws-cdk-blocks/create-blocks-app templates/default/package.json',
			]);
			assert.deepEqual(input.fixed, [['x', 'y']]);
			assert.deepEqual(wiringProblems(input), ['@aws-cdk-blocks/core@1.0.1: no packed tarball at this version in the registry']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
