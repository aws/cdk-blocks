// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `@strands-agents/sdk` imports its required peer dependencies from its main entry, and a
 * package manager that does not install peers automatically (pnpm with
 * `autoInstallPeers: false`, npm with `legacy-peer-deps`) leaves it to the dependent
 * package to supply them. The app only declares the `aws-cdk-blocks` umbrella, so that
 * dependent is this package: a required Strands peer that is not in its `dependencies`
 * is missing from the app, and esbuild then fails to bundle the backend (it resolves the
 * `import()` in loadStrands() whether or not the app creates an Agent).
 *
 * Strands has renamed a required peer before, so this reads the installed manifest
 * instead of pinning a list.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Manifest {
	name?: string;
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** Strands does not export `./package.json`, so walk up from its resolved entry. */
function strandsManifest(): Manifest {
	let dir = dirname(fileURLToPath(import.meta.resolve('@strands-agents/sdk')));
	for (;;) {
		const candidate = join(dir, 'package.json');
		if (existsSync(candidate)) {
			const manifest: Manifest = JSON.parse(readFileSync(candidate, 'utf-8'));
			if (manifest.name === '@strands-agents/sdk') return manifest;
		}
		const parent = dirname(dir);
		assert.notStrictEqual(parent, dir, 'package.json of @strands-agents/sdk not found');
		dir = parent;
	}
}

test('lists every required peer dependency of @strands-agents/sdk in dependencies', () => {
	const own: Manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
	const strands = strandsManifest();
	const requiredPeers = Object.keys(strands.peerDependencies ?? {}).filter(
		(name) => !strands.peerDependenciesMeta?.[name]?.optional,
	);
	// `dependencies` only: a peer of this package would again be left to the app to install.
	const missing = requiredPeers.filter((name) => !(name in (own.dependencies ?? {})));
	assert.deepStrictEqual(missing, [], `required peers of @strands-agents/sdk missing from dependencies: ${missing.join(', ')}`);
});
