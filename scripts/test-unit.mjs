// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The workspace scripts start many isolated Node processes loading the same CDK,
// SDK and TypeScript modules. Share compiled bytecode within one invocation,
// not module state, test results, or a cache from a previous build.
const env = { ...process.env };
const args = ['run', 'test', '--workspaces', ...process.argv.slice(2)];
const coverage = env.NODE_V8_COVERAGE || env.NODE_OPTIONS?.includes('test-coverage') || args.includes('--experimental-test-coverage');
const cache = !coverage && env.NODE_COMPILE_CACHE === undefined && !env.NODE_DISABLE_COMPILE_CACHE
	? mkdtempSync(join(tmpdir(), 'cdk-blocks-unit-'))
	: undefined;
try {
	if (cache) env.NODE_COMPILE_CACHE = cache;
	const result = spawnSync(process.execPath, [env.npm_execpath, ...args], {
		env,
		stdio: 'inherit',
	});
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
} finally {
	if (cache) rmSync(cache, { recursive: true, force: true });
}
