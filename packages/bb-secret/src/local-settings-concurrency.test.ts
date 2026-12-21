// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AppSetting` and `Secret` share `.cdk-blocks/local/data/settings.json`, and a project can have
 * several processes writing it at once (the dev server, a test run, a script). Each write reads
 * the whole file and replaces it, so without a lock held over both steps one process replaces the
 * file with a copy that lacks what another one has just written.
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AppSetting } from '@aws-cdk-blocks/bb-app-setting';
import { Scope } from '@aws-cdk-blocks/core';
import { Secret } from './index.mock.js';

const WRITER = fileURLToPath(new URL('./test-support/local-settings-writer.js', import.meta.url));

test('processes writing different settings and secrets at once keep every key', async () => {
	const names = ['a', 'b', 'c', 'd', 'e', 'f'];
	const perWriter = 10;
	const project = mkdtempSync(join(tmpdir(), 'bb-secret-concurrency-'));
	try {
		const writers = names.map((name) =>
			spawn(process.execPath, [WRITER, name, String(perWriter)], {
				cwd: project,
				stdio: ['pipe', 'pipe', 'inherit'],
			}),
		);
		const exits = writers.map((writer) => once(writer, 'exit'));
		await Promise.all(writers.map((writer) => once(writer.stdout, 'data')));
		for (const writer of writers) writer.stdin.end();
		assert.deepStrictEqual(
			(await Promise.all(exits)).map(([code]) => code),
			names.map(() => 0),
		);

		const data = join(project, '.cdk-blocks', 'local', 'data');
		const settings = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8'));
		const versions = JSON.parse(readFileSync(join(data, 'secret-versions.json'), 'utf8'));
		const lost: string[] = [];
		for (const name of names) {
			for (let i = 0; i < perWriter; i++) {
				const setting = `writer-${name}-setting-${i}`;
				const secret = `writer-${name}-secret-${i}`;
				if (settings[setting] !== `setting ${name} ${i}`) lost.push(setting);
				if (settings[secret] !== `secret ${name} ${i}`) lost.push(secret);
				if (versions[secret]?.[0]?.value !== `secret ${name} ${i}`) lost.push(`${secret} (version history)`);
			}
		}
		assert.deepStrictEqual(lost, [], `${lost.length} of ${names.length * perWriter * 3} writes were lost`);
		assert.deepStrictEqual(readdirSync(data).sort(), ['secret-versions.json', 'settings.json']);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
});

test('put() of a setting and of a secret wait for the lock without blocking the event loop', async () => {
	const cwd = process.cwd();
	const project = mkdtempSync(join(tmpdir(), 'bb-secret-lock-wait-'));
	process.chdir(project);
	try {
		const scope = new Scope('waiting');
		const setting = new AppSetting(scope, 'setting', { value: 'initial' });
		const secret = new Secret(scope, 'secret', { allowRuntimeWrite: true });
		const data = join('.cdk-blocks', 'local', 'data');
		const lock = join(data, 'settings.json.lock');
		writeFileSync(lock, '');

		let settled = false;
		const writes = Promise.all([setting.put('new setting'), secret.put('new secret')]).finally(() => {
			settled = true;
		});
		// Each write has a staged lock file while it waits.
		while (!settled && readdirSync(data).filter((file) => file.endsWith('.tmp')).length < 2) await setImmediate();
		rmSync(lock);
		await writes;

		assert.strictEqual(await setting.get(), 'new setting');
		assert.strictEqual(await secret.get(), 'new secret');
	} finally {
		process.chdir(cwd);
		rmSync(project, { recursive: true, force: true });
	}
});
