// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Tells update-api-reports.sh which API reports can have changed.
 *
 *   node scripts/api-report-inputs.mjs stale <state>          print the package directories to extract
 *   node scripts/api-report-inputs.mjs save <state> <dir>...  record the inputs of a finished report
 *
 * `stale` writes the inputs it saw to the file <state>. `save` records nothing
 * for a package whose inputs changed since then: a build that ran during the
 * extraction leaves it unknown which declarations the report describes.
 *
 * A report is a function of the package's declarations, those of the workspace
 * packages it depends on (directly or not), the installed dependency tree and
 * the API Extractor configuration. The record also holds the API.md it
 * produced, so an edited or reverted API.md is extracted again. It is kept in
 * the package's git-ignored `temp/`, so a fresh checkout extracts everything.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PACKAGES = join(ROOT, 'packages');

const digest = (...parts) => {
	const hash = createHash('sha256');
	for (const part of parts) hash.update(`${part.length}\0`).update(part);
	return hash.digest('hex');
};
const digestFile = (file) => (existsSync(file) ? digest(readFileSync(file)) : 'missing');

/** Package name → its directory, manifest and the digest of its own declarations. */
const packages = new Map();
for (const { name: entry } of readdirSync(PACKAGES, { withFileTypes: true }).filter((e) => e.isDirectory())) {
	const dir = join(PACKAGES, entry);
	if (!existsSync(join(dir, 'package.json'))) continue;
	const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
	const dist = join(dir, 'dist');
	const declarations = (existsSync(dist) ? readdirSync(dist, { recursive: true }) : [])
		.filter((file) => /\.d\.[cm]?ts$/.test(file) && !/\.test\.d\.[cm]?ts$/.test(file))
		.sort()
		.flatMap((file) => [file, readFileSync(join(dist, file))]);
	const own = digest(...declarations, digestFile(join(dir, 'package.json')), digestFile(join(dir, 'api-extractor.json')));
	packages.set(manifest.name, { dir, manifest, own });
}

const shared = digest(
	process.version,
	digestFile(join(ROOT, 'node_modules', '.package-lock.json')),
	digestFile(join(ROOT, 'api-extractor.base.json')),
	digestFile(join(ROOT, 'tsconfig.base.json')),
	digestFile(join(ROOT, 'scripts', 'update-api-reports.sh')),
);

/** The package's name and every workspace package it reaches. */
function closure(name, seen = new Set()) {
	const pkg = packages.get(name);
	if (!pkg || seen.has(name)) return seen;
	seen.add(name);
	const { dependencies, devDependencies, peerDependencies, optionalDependencies } = pkg.manifest;
	for (const dep of Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies, ...optionalDependencies })) {
		closure(dep, seen);
	}
	return seen;
}

function inputsOf({ dir, manifest }) {
	const inputs = [...closure(manifest.name)].sort().flatMap((name) => [name, packages.get(name).own]);
	return digest(shared, digestFile(join(dir, 'tsconfig.json')), ...inputs);
}
const record = (dir, inputs) => digest(inputs, digestFile(join(dir, 'API.md')));
const recordFile = (dir) => join(dir, 'temp', 'api-report-inputs');

const [command, state, ...dirs] = process.argv.slice(2);
if (command === 'stale' && state) {
	const before = {};
	for (const pkg of packages.values()) {
		if (!existsSync(join(pkg.dir, 'api-extractor.json'))) continue;
		const file = recordFile(pkg.dir);
		const inputs = inputsOf(pkg);
		if (existsSync(file) && readFileSync(file, 'utf8') === record(pkg.dir, inputs)) continue;
		before[pkg.dir] = inputs;
		console.log(pkg.dir);
	}
	writeFileSync(state, JSON.stringify(before));
} else if (command === 'save' && state) {
	const before = JSON.parse(readFileSync(state, 'utf8'));
	const done = new Set(dirs.map((dir) => resolve(dir)));
	for (const pkg of packages.values()) {
		if (!done.has(pkg.dir)) continue;
		const inputs = inputsOf(pkg);
		if (inputs !== before[pkg.dir]) continue;
		mkdirSync(dirname(recordFile(pkg.dir)), { recursive: true });
		writeFileSync(recordFile(pkg.dir), record(pkg.dir, inputs));
	}
} else {
	console.error('Usage: node scripts/api-report-inputs.mjs stale <state> | save <state> <package dir>...');
	process.exit(1);
}
