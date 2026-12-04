// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Source rules that no type or runtime test can see, checked as text scans over
 * the non-test sources of every package.
 *
 * Run: node --test dist/source-rules.test.js
 */
import assert from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');
const packageDirs = readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
	.filter((d) => d.isDirectory())
	.map((d) => d.name)
	.sort();

/** Non-test TypeScript sources under `packages/<pkg>/src`, as repo-relative paths. */
function sourceFiles(pkg: string): string[] {
	const src = join(repoRoot, 'packages', pkg, 'src');
	if (!existsSync(src)) return [];
	return readdirSync(src, { recursive: true, encoding: 'utf-8' })
		.map((file) => file.replaceAll('\\', '/'))
		.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
		.map((file) => `packages/${pkg}/src/${file}`)
		.sort();
}

/** `path:line  text` for every non-comment line of `file` that matches `pattern`. */
function matchingLines(file: string, pattern: RegExp): string[] {
	return readFileSync(join(repoRoot, file), 'utf-8')
		.split('\n')
		.flatMap((line, i) =>
			pattern.test(line) && !/^\s*(?:\/\/|\*|\/\*)/.test(line) ? [`${file}:${i + 1}  ${line.trim()}`] : [],
		);
}

test('source-rules discovery sanity check', () => {
	const blocks = packageDirs.filter((pkg) => pkg.startsWith('bb-'));
	assert.ok(blocks.length >= 19, `Expected ≥19 bb-* packages, found ${blocks.length}`);
	const files = packageDirs.flatMap(sourceFiles);
	assert.ok(files.length >= 300, `Expected ≥300 non-test sources under packages/*/src, found ${files.length}`);
	assert.ok(files.includes('packages/bb-kv-store/src/index.cdk.ts'));
});

// The Lambda environment is capped at 4 KB in total. Each block that adds its own
// variables moves every app closer to the cap, and the deploy fails only once an
// app has enough blocks: far from the block that caused it.
const ENVIRONMENT_OWNERS = new Set(['bb-lambda-compute', 'bb-container-compute']);

test('blocks pass their config through registerConfig(), not .addEnvironment()', () => {
	const offenders = packageDirs
		.filter((pkg) => pkg.startsWith('bb-') && !ENVIRONMENT_OWNERS.has(pkg))
		.flatMap(sourceFiles)
		.filter((file) => !file.includes('/test-support/'))
		.flatMap((file) => matchingLines(file, /\.addEnvironment\(/));
	assert.deepStrictEqual(
		offenders,
		[],
		`These Building Block sources set a compute environment variable directly:\n  ${offenders.join('\n  ')}\n\n` +
			'The Lambda environment is capped at 4 KB across all blocks, so it overflows only once an app has enough of ' +
			"them. Replace the call with `registerConfig(this, '<KEY>', value)` from `@aws-cdk-blocks/core/cdk` and read " +
			'it at runtime with `getConfig()`. Only bb-lambda-compute and bb-container-compute, which own the environment, ' +
			'and `test-support/` helpers may call `.addEnvironment()`.',
	);
});

// An annotation without an id cannot be acknowledged by the app that sees it, so
// a warning the app has accepted keeps failing `cdk synth --strict` forever.
const PREDATES_V2 = 'predates the V2 rule; converting changes the annotation id an app may have acknowledged';

/** Files that still call `.addWarning(` / `.addInfo(`, with the exact number of calls. */
const LEGACY_ANNOTATION_CALLS: Record<string, { count: number; reason: string }> = {
	'packages/core/src/cdk/role-policy-packing.ts': { count: 1, reason: PREDATES_V2 },
	'packages/hosting/src/constructs/apigw_construct.ts': { count: 1, reason: PREDATES_V2 },
	'packages/hosting/src/constructs/apigw_rest_construct.ts': { count: 1, reason: PREDATES_V2 },
	'packages/hosting/src/constructs/cdn_construct.ts': { count: 1, reason: PREDATES_V2 },
	'packages/hosting/src/constructs/compute_construct.ts': { count: 1, reason: PREDATES_V2 },
	'packages/pipeline/src/pipeline-construct.ts': { count: 1, reason: PREDATES_V2 },
};

test('synth annotations use addWarningV2 / addInfoV2 with a stable id', () => {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const file of packageDirs.flatMap(sourceFiles)) {
		const calls = matchingLines(file, /\.(?:addWarning|addInfo)\(/);
		if (calls.length === 0) continue;
		seen.add(file);
		const allowed = LEGACY_ANNOTATION_CALLS[file]?.count ?? 0;
		if (calls.length > allowed) {
			problems.push(
				`${file} has ${calls.length} call(s) to .addWarning( / .addInfo(, ${allowed} allowed:\n    ${calls.join('\n    ')}\n` +
					"    → use `Annotations.of(scope).addWarningV2('@aws-cdk-blocks/<package>:<StableId>', message)` " +
					'(or `addInfoV2`); the id lets an app acknowledge the annotation.',
			);
		} else if (calls.length < allowed) {
			problems.push(
				`${file} now has ${calls.length} call(s) but LEGACY_ANNOTATION_CALLS allows ${allowed}\n` +
					`    → lower its count to ${calls.length} in packages/blocks/src/source-rules.test.ts.`,
			);
		}
	}
	for (const [file, { reason }] of Object.entries(LEGACY_ANNOTATION_CALLS)) {
		if (!seen.has(file)) {
			problems.push(
				`${file} no longer calls .addWarning( / .addInfo(\n` +
					'    → remove its LEGACY_ANNOTATION_CALLS entry in packages/blocks/src/source-rules.test.ts.',
			);
		}
		if (!reason.trim()) problems.push(`${file}: LEGACY_ANNOTATION_CALLS entry has an empty reason`);
	}
	assert.deepStrictEqual(problems, [], problems.join('\n'));
});

/** Test sources under `packages/<pkg>/src`, as repo-relative paths. */
function testFiles(pkg: string): string[] {
	const src = join(repoRoot, 'packages', pkg, 'src');
	if (!existsSync(src)) return [];
	return readdirSync(src, { recursive: true, encoding: 'utf-8' })
		.map((file) => file.replaceAll('\\', '/'))
		.filter((file) => /\.test\.tsx?$/.test(file))
		.map((file) => `packages/${pkg}/src/${file}`)
		.sort();
}

// The test scripts load scripts/test-telemetry-off.env, but a child started with a
// hand-built `env` does not inherit it. Such a child sent real usage events from a
// developer's machine, and on a machine that had never run the CLI it printed the
// first-run notice to stderr: the suite failed once and passed ever after.
test('a test that builds a child process environment by hand turns telemetry off in it', () => {
	const offenders: string[] = [];
	for (const file of packageDirs.flatMap(testFiles)) {
		const lines = readFileSync(join(repoRoot, file), 'utf-8').split('\n');
		lines.forEach((line, i) => {
			if (!/\benv:\s*\{\s*PATH:\s*process\.env\.PATH\b/.test(line)) return;
			const literal = lines.slice(i, i + 6).join('\n');
			const end = literal.indexOf('}');
			if (!(end === -1 ? literal : literal.slice(0, end)).includes('CDK_DISABLE_CLI_TELEMETRY')) {
				offenders.push(`${file}:${i + 1}  ${line.trim()}`);
			}
		});
	}
	assert.deepStrictEqual(
		offenders,
		[],
		`These tests start a child process with a hand-built environment that leaves telemetry on:\n  ${offenders.join('\n  ')}\n\n` +
			"Add `CDK_DISABLE_CLI_TELEMETRY: '1'` to the `env` object (before any `...env` spread, so a test that checks " +
			'telemetry can still turn it on). The child does not inherit scripts/test-telemetry-off.env.',
	);
});
