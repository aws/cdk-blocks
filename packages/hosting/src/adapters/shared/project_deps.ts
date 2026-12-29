// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** What the app itself declares in its `package.json`. */
import * as fs from 'fs';
import * as path from 'path';

/**
 * Read the merged dependency map from the project's `package.json`.
 *
 * Merges `dependencies` + `devDependencies` + `peerDependencies` (later
 * sources win, matching install resolution order). Returns `{}` for any
 * read or parse failure — callers that need a hard error on syntax
 * problems should use `readProjectDepsStrict` instead.
 * @param projectDir - absolute path to the project root
 */
export const readProjectDeps = (projectDir: string): Record<string, string> => {
	const pkgPath = path.join(projectDir, 'package.json');
	if (!fs.existsSync(pkgPath)) return {};
	try {
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		return {
			...pkg.dependencies,
			...pkg.devDependencies,
			...pkg.peerDependencies,
		};
	} catch {
		return {};
	}
};

/**
 * How to deploy a TanStack Start app that has no `nitro` dependency, or
 * `undefined` for any other app. For the errors about a missing static build:
 * TanStack Start alone isn't detected as a Nitro app, because its SPA mode
 * builds a static site.
 * @param projectDir - absolute path to the project root
 */
export const tanStackStartWithoutNitroHint = (projectDir: string): string | undefined => {
	const deps = readProjectDeps(projectDir);
	if ('nitro' in deps) return undefined;
	const start = ['@tanstack/react-start', '@tanstack/solid-start', '@tanstack/vue-start'].find(
		(name) => name in deps,
	);
	if (!start) return undefined;
	return (
		`This app uses ${start}, whose server Hosting deploys through Nitro. Install \`nitro\`, add the Nitro plugin ` +
		"(`nitro()` from `nitro/vite`) to the Vite config, set `framework: 'nitro'` and leave out `buildCommand` and " +
		'`buildOutputDir`. For a TanStack Start SPA-mode build, set `buildOutputDir` to the directory that has its index.html.'
	);
};
