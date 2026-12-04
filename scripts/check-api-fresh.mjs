// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// `npm run check:api`: regenerates every package's API report and fails when a
// report on disk was stale, then applies the report rules
// (scripts/check-api-reports.ts).
//
// Staleness is "regenerating changed the file", compared by content. It does not
// ask Git, so it gives the same answer in CI and in a working tree where the
// regenerated report is not committed yet.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const REPORT = /^API(-\w+)?\.md$/;

/** Content hash of every `packages/<name>/API*.md`, by repo-relative path. */
function reportHashes() {
	const hashes = new Map();
	for (const dir of readdirSync(join(ROOT, 'packages'), { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		for (const file of readdirSync(join(ROOT, 'packages', dir.name))) {
			if (!REPORT.test(file)) continue;
			const path = `packages/${dir.name}/${file}`;
			hashes.set(path, createHash('sha256').update(readFileSync(join(ROOT, path))).digest('hex'));
		}
	}
	return hashes;
}

/**
 * The reports that regeneration changed, created or removed.
 *
 * @param before path → content hash before regenerating
 * @param after path → content hash after regenerating
 * @returns the affected repo-relative paths, sorted
 */
export function staleReports(before, after) {
	const paths = new Set([...before.keys(), ...after.keys()]);
	return [...paths].filter((path) => before.get(path) !== after.get(path)).sort();
}

function run(cmd, args) {
	return spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
}

function main() {
	const before = reportHashes();
	const generated = run('bash', ['scripts/update-api-reports.sh']);
	if (generated !== 0) return generated;
	const stale = staleReports(before, reportHashes());
	if (stale.length > 0) {
		console.error(
			`\n❌ API reports were out of date:\n${stale.map((path) => `   • ${path}`).join('\n')}\n\n` +
				'They are regenerated now. If the API change is intended, review the diff and commit the reports; ' +
				'if not, the source change that caused it is the bug.\n',
		);
		return 1;
	}
	const tsx = join(ROOT, 'node_modules', '.bin', 'tsx');
	return run(existsSync(tsx) ? tsx : 'npx', existsSync(tsx) ? ['scripts/check-api-reports.ts'] : ['tsx', 'scripts/check-api-reports.ts']);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main());
