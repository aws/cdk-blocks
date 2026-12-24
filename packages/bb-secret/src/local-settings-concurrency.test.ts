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
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
