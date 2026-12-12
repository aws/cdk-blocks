// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the code every container-based compute boots from: the generated
 * parent entry (`containerMainEntry`) and the dependency-free `bootstrap.mjs`,
 * each run as a real Node process against stubs.
 */

import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { containerMainEntry } from './container-code/bundle.js';

// This file sits beside container-code/, not in it: core's test script globs
// dist/**/*.test.js, which the shell expands one directory deep.
const __dirname = dirname(fileURLToPath(import.meta.url));
/** The committed bootstrap in core's `src` (dist/cdk → src/cdk/container-code). */
const BOOTSTRAP = join(__dirname, '..', '..', 'src', 'cdk', 'container-code', 'bootstrap.mjs');
let tmpDir: string;

before(() => {
	tmpDir = mkdtempSync(join(tmpdir(), 'container-code-'));
});

after(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

describe('containerMainEntry', () => {
	test("serves the backend's API only when the compute says it serves API traffic", () => {
		const entry = containerMainEntry('/app/backend.js');
		assert.match(entry, /const backend = await import\("\/app\/backend\.js"\);/);
		assert.match(
			entry,
			/await runContainer\(process\.env\.BLOCKS_CONTAINER_SERVES_API === 'true' \? \{ backend \} : \{\}\);/,
		);
	});

	test('the parent entry points the job worker at the boot directory', () => {
		// Run the generated entry against stub modules and read the path it sets,
		// rather than matching its source text.
		const dir = join(tmpDir, 'entry-run');
		const coreDir = join(dir, 'node_modules', '@aws-cdk-blocks', 'core');
		mkdirSync(coreDir, { recursive: true });
		writeFileSync(
			join(coreDir, 'package.json'),
			'{"name":"@aws-cdk-blocks/core","type":"module","main":"index.js"}',
		);
		writeFileSync(
			join(coreDir, 'index.js'),
			'export const loadConfigToProcessEnv = async () => {};\n' +
				'export const runContainer = async () => { console.log(process.env.BLOCKS_JOB_WORKER_ENTRY); };\n',
		);
		const backend = join(dir, 'backend.mjs');
		writeFileSync(backend, 'export default {};\n');
		const entryFile = join(dir, 'entry.mjs');
		writeFileSync(entryFile, containerMainEntry(backend));

		const workerEntry = (appDir?: string) => {
			const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
			if (appDir !== undefined) env.BLOCKS_APP_DIR = appDir;
			const result = spawnSync(process.execPath, [entryFile], { cwd: dir, encoding: 'utf8', env });
			assert.strictEqual(result.status, 0, result.stderr);
			return result.stdout.trim();
		};
		assert.strictEqual(workerEntry('/home/node/app'), '/home/node/app/worker.js');
		assert.strictEqual(workerEntry(), '/app/worker.js', 'falls back to /app when BLOCKS_APP_DIR is unset');
	});
});

describe('bootstrap.mjs', () => {
	test('creates the boot directory from BLOCKS_APP_DIR before fetching anything', () => {
		const appDir = join(tmpDir, 'boot-dir', 'app');
		const result = spawnSync(process.execPath, [BOOTSTRAP], {
			encoding: 'utf8',
			env: {
				PATH: process.env.PATH,
				BLOCKS_APP_DIR: appDir,
				BLOCKS_CODE_BUCKET: 'bucket',
				BLOCKS_CODE_MAIN_KEY: 'main.js',
				BLOCKS_CODE_WORKER_KEY: 'worker.js',
				BLOCKS_CODE_PKG_KEY: 'package.json',
				AWS_REGION: 'us-east-1',
			},
		});
		// No credentials endpoint is set, so it stops there; the directory must already exist.
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /no ECS container credentials endpoint/);
		assert.ok(existsSync(appDir), `bootstrap should create ${appDir} from BLOCKS_APP_DIR`);
	});

	test('sends the token from AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE to the credentials endpoint', async () => {
		// The token EKS Pod Identity projects into the pod, ending in a newline as a file would.
		const tokenFile = join(tmpDir, 'pod-identity-token');
		writeFileSync(tokenFile, 'projected-token\n');
		const seen: (string | undefined)[] = [];
		// Stands in for the Pod Identity agent: records the header, then refuses so the bootstrap stops.
		const server = createServer((req, res) => {
			seen.push(req.headers.authorization);
			res.writeHead(403).end();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		try {
			const child = spawn(process.execPath, [BOOTSTRAP], {
				env: {
					PATH: process.env.PATH,
					BLOCKS_APP_DIR: join(tmpDir, 'pod-identity-app'),
					BLOCKS_CODE_BUCKET: 'bucket',
					BLOCKS_CODE_MAIN_KEY: 'main.js',
					BLOCKS_CODE_WORKER_KEY: 'worker.js',
					BLOCKS_CODE_PKG_KEY: 'package.json',
					AWS_REGION: 'us-east-1',
					AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${port}/v1/credentials`,
					AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: tokenFile,
				},
			});
			const status = await new Promise<number | null>((resolve) => child.on('exit', resolve));
			assert.strictEqual(status, 1, 'the refused credentials request stops the bootstrap');
		} finally {
			server.close();
		}
		assert.deepStrictEqual(seen, ['projected-token']);
	});
});
