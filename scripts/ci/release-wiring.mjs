// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Checks that a packed release is wired together: every package and template
// points at versions this release contains. It reads the tarballs
// `npm run publish:local` packed into dist-registry/ (what npm would publish),
// not the source tree, and fails when:
//
//   - a public workspace package has no tarball at its version, or its
//     dist-tag `latest` is another version;
//   - a packed manifest names another package or version than its source;
//   - a packed package depends (dependencies, peer or optional) on a private
//     workspace package, which npm will never have;
//   - any internal dependency range of a packed package (devDependencies too:
//     create-blocks-app's are the ranges it stamps into new apps) does not match
//     the version of that package in this release;
//   - a template in the packed create-blocks-app names an @aws-cdk-blocks
//     package this release does not publish, leaves a `*` the CLI has no range
//     to stamp, or pins a range this release does not match;
//   - the packages of a changesets `fixed` group have different versions.
//
// Ranges are checked with a small matcher for `*`, exact versions, `^` and `~`
// (all this repository uses); any other syntax fails the check rather than
// passing unchecked.
//
// Usage: node scripts/ci/release-wiring.mjs [--registry <dir>]  (default dist-registry)
// Tested by scripts/ci/release-wiring.test.mjs.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'];
const INSTALLED_FIELDS = new Set(['dependencies', 'peerDependencies', 'optionalDependencies']);
const CLI_PKG = '@aws-cdk-blocks/create-blocks-app';
const isBlocksName = (name) => name === 'aws-cdk-blocks' || name.startsWith('@aws-cdk-blocks/');
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(text) {
	const m = VERSION.exec(text);
	if (!m) return null;
	return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

function comparePre(a, b) {
	if (a.length === 0 || b.length === 0) return b.length - a.length; // a release sorts after its prereleases
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] === undefined) return -1;
		if (b[i] === undefined) return 1;
		const na = /^\d+$/.test(a[i]);
		const nb = /^\d+$/.test(b[i]);
		if (na && nb && +a[i] !== +b[i]) return +a[i] - +b[i];
		if (na !== nb) return na ? -1 : 1;
		if (!na && a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
	}
	return 0;
}

function compare(a, b) {
	return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.pre, b.pre);
}

/**
 * Whether `version` matches `range`, for the range forms this repository uses:
 * `*`, an exact version, `^x.y.z` and `~x.y.z`. A prerelease matches a `^` or
 * `~` range only when the range names a prerelease of the same x.y.z, as in npm.
 * @throws on any other range syntax, so an unknown form never passes unchecked.
 */
export function satisfies(version, range) {
	const v = parseVersion(version);
	if (!v) throw new Error(`"${version}" is not a version`);
	const r = range.trim();
	if (r === '*') return true;
	const op = r[0] === '^' || r[0] === '~' ? r[0] : '';
	const base = parseVersion(r.slice(op.length));
	if (!base) throw new Error(`unsupported range "${range}" (only *, x.y.z, ^x.y.z and ~x.y.z are checked)`);
	if (!op) return compare(v, base) === 0;
	if (v.pre.length > 0) {
		const sameTuple = v.major === base.major && v.minor === base.minor && v.patch === base.patch;
		if (!sameTuple || base.pre.length === 0) return false;
	}
	if (compare(v, base) < 0) return false;
	let upper;
	if (op === '~') upper = { major: base.major, minor: base.minor + 1, patch: 0, pre: [] };
	else if (base.major > 0) upper = { major: base.major + 1, minor: 0, patch: 0, pre: [] };
	else if (base.minor > 0) upper = { major: 0, minor: base.minor + 1, patch: 0, pre: [] };
	else upper = { major: 0, minor: 0, patch: base.patch + 1, pre: [] };
	return compare({ ...v, pre: [] }, upper) < 0;
}

/** A range check that reports an unsupported range as a problem, not a crash. */
function rangeProblem(where, name, range, version) {
	try {
		return satisfies(version, range) ? null : `${where}: ${name} "${range}" does not match ${version}, the version in this release`;
	} catch (err) {
		return `${where}: ${name}: ${err.message}`;
	}
}

/**
 * The wiring problems of a packed release; an empty list means it is wired up.
 *
 * @param release   name -> version of every public workspace package
 * @param privates  names of the private workspace packages
 * @param packed    [{ name, version, manifest }]: the package.json read from each
 *                  public package's tarball (manifest null when it has none)
 * @param latest    name -> the registry's dist-tag `latest`
 * @param templates [{ where, manifest }]: the template manifests inside the
 *                  packed create-blocks-app
 * @param fixed     the changesets `fixed` groups
 */
export function wiringProblems({ release, privates, packed, latest = new Map(), templates = [], fixed = [] }) {
	const problems = [];
	const internal = (name) => release.has(name) || privates.has(name);
	const byName = new Map(packed.map((p) => [p.name, p]));

	for (const [name, version] of release) {
		const entry = byName.get(name);
		if (!entry?.manifest) {
			problems.push(`${name}@${version}: no packed tarball at this version in the registry`);
			continue;
		}
		if (latest.has(name) && latest.get(name) !== version) {
			problems.push(`${name}: the registry's latest is ${latest.get(name)}, not ${version}`);
		}
		const { manifest } = entry;
		if (manifest.name !== name || manifest.version !== version) {
			problems.push(`${name}@${version}: the packed package.json says ${manifest.name}@${manifest.version}`);
		}
		for (const field of DEP_FIELDS) {
			for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
				if (!internal(dep)) continue;
				const where = `${name} ${field}`;
				if (privates.has(dep)) {
					if (INSTALLED_FIELDS.has(field)) problems.push(`${where}: ${dep} is a private workspace package, npm will not have it`);
					continue;
				}
				const problem = rangeProblem(where, dep, range, release.get(dep));
				if (problem) problems.push(problem);
			}
		}
	}

	const stamps = byName.get(CLI_PKG)?.manifest?.devDependencies ?? {};
	for (const { where, manifest } of templates) {
		for (const field of DEP_FIELDS) {
			for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
				if (!isBlocksName(dep) && !internal(dep)) continue;
				const at = `${where} ${field}`;
				if (!release.has(dep)) {
					problems.push(`${at}: ${dep} is not a package this release publishes`);
					continue;
				}
				if (range === '*') {
					if (!stamps[dep]) problems.push(`${at}: ${dep} is "*" but ${CLI_PKG} lists no devDependency range to stamp`);
					continue; // the stamp's own range is checked with create-blocks-app's devDependencies
				}
				const problem = rangeProblem(at, dep, range, release.get(dep));
				if (problem) problems.push(problem);
			}
		}
	}

	for (const group of fixed) {
		const versions = new Set(group.filter((name) => release.has(name)).map((name) => release.get(name)));
		if (versions.size > 1) problems.push(`fixed group ${group.join(', ')}: versions differ (${[...versions].join(', ')})`);
	}
	return problems;
}

/** The file names inside a .tgz. */
function listTarball(file) {
	return execFileSync('tar', ['-tzf', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
}

/** One file of a .tgz, as text. */
function readFromTarball(file, entry) {
	return execFileSync('tar', ['-xzOf', file, entry], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** Reads the release, the packed manifests and the templates from the tree and the registry. */
export function collect({ root, registryDir }) {
	const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const release = new Map();
	const privates = new Set();
	for (const dir of rootPkg.workspaces ?? []) {
		if (/[*?[{]/.test(dir)) throw new Error(`cannot expand the workspace glob "${dir}"; list workspaces explicitly`);
		const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
		if (pkg.private) privates.add(pkg.name);
		else release.set(pkg.name, pkg.version);
	}

	const packed = [];
	const latest = new Map();
	let templates = [];
	for (const [name, version] of release) {
		const dir = join(registryDir, 'registry', ...name.split('/'));
		const indexFile = join(dir, 'index.json');
		if (existsSync(indexFile)) {
			const tag = JSON.parse(readFileSync(indexFile, 'utf8'))['dist-tags']?.latest;
			if (tag) latest.set(name, tag);
		}
		const tarball = join(dir, '-', `${name.split('/').pop()}-${version}.tgz`);
		if (!existsSync(tarball)) {
			packed.push({ name, version, manifest: null });
			continue;
		}
		packed.push({ name, version, manifest: JSON.parse(readFromTarball(tarball, 'package/package.json')) });
		if (name === CLI_PKG) {
			templates = listTarball(tarball)
				.filter((entry) => /^package\/templates\/.+\/package\.json$/.test(entry) && !entry.includes('/node_modules/'))
				.map((entry) => ({ where: entry.replace(/^package\//, `${name} `), manifest: JSON.parse(readFromTarball(tarball, entry)) }));
		}
	}

	const changesetConfig = join(root, '.changeset', 'config.json');
	const fixed = existsSync(changesetConfig) ? (JSON.parse(readFileSync(changesetConfig, 'utf8')).fixed ?? []) : [];
	return { release, privates, packed, latest, templates, fixed };
}

function main() {
	const { values } = parseArgs({ options: { registry: { type: 'string', default: 'dist-registry' } } });
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const input = collect({ root, registryDir: join(root, values.registry) });
	const problems = wiringProblems(input);
	const deps = input.packed.reduce((n, p) => n + DEP_FIELDS.reduce((m, f) => m + Object.keys(p.manifest?.[f] ?? {}).length, 0), 0);
	console.log(`Checked ${input.release.size} packages (${deps} dependency entries) and ${input.templates.length} template manifests.`);
	if (input.templates.length === 0) problems.push(`${CLI_PKG}: no template package.json found in its tarball`);
	for (const problem of problems) console.log(`::error::${problem}`);
	if (problems.length > 0) {
		console.log(`${problems.length} wiring problem(s).`);
		return 1;
	}
	console.log('Every internal dependency and template pin resolves to a version in this release.');
	return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	process.exit(main());
}
