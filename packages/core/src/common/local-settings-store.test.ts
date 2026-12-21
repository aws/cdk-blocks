// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	LocalEntries,
	MockDataFileError,
	MockDataLockError,
	readLocalEntries,
	readLocalEntryJson,
	seedLocalEntries,
	updateLocalEntries,
} from './local-settings-store.js';

const VERSIONS = 'secret-versions.json';

let dir: string;
let settingsFile: string;
let lockFile: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'local-settings-store-'));
	settingsFile = join(dir, 'settings.json');
	lockFile = join(dir, 'settings.json.lock');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const settingsText = () => readFileSync(settingsFile, 'utf8');
/** Set one entry of a document that already has text. */
const setIn = (text: string, key: string, value: unknown) => {
	const entries = new LocalEntries(text);
	entries.set(key, value);
	return entries.toString();
};

describe('LocalEntries', () => {
	test('leaves other entries byte for byte, including values a parse would change', () => {
		const text = '{\n  "a": -0,\n  "b": 1e400,\n  "c": 9007199254740993,\n  "d": "x"\n}';
		const out = setIn(text, 'd', 'y');
		assert.equal(out, '{\n  "a": -0,\n  "b": 1e400,\n  "c": 9007199254740993,\n  "d": "y"\n}');
	});

	test('output matches JSON.stringify layout for ordinary values', () => {
		const obj = { a: 1, nested: { list: [1, 2, { z: 'q' }] }, s: 'with "quotes", commas } and ]' };
		const text = JSON.stringify(obj, null, 2);
		assert.equal(setIn(text, 'a', 2), JSON.stringify({ ...obj, a: 2 }, null, 2));
		assert.equal(setIn(text, 's', 'new'), JSON.stringify({ ...obj, s: 'new' }, null, 2));
	});

	test('adds a new entry at the end and writes a nested value with the same layout', () => {
		const out = setIn('{\n  "a": 1\n}', 'b', { k: [1, 2] });
		assert.equal(out, JSON.stringify({ a: 1, b: { k: [1, 2] } }, null, 2));
	});

	test('writes a nested value as compact JSON when asked to', () => {
		const entries = new LocalEntries('{}');
		entries.set('a', { k: [1, 2] }, 0);
		entries.setJson('b', '{"k":-0}');
		assert.equal(entries.toString(), '{\n  "a": {"k":[1,2]},\n  "b": {"k":-0}\n}');
	});

	test('removes an entry', () => {
		assert.equal(setIn('{"a":1,"b":2}', 'a', undefined), '{\n  "b": 2\n}');
		const entries = new LocalEntries('{"a":1}');
		entries.delete('a');
		assert.equal(entries.toString(), '{}');
	});

	test('passes the entry key to toJSON, as JSON.stringify of the whole object does', () => {
		const value = { toJSON: (key: string) => ({ key }) };
		const out = setIn('{"a": 1}', 'b', value);
		assert.equal(out, JSON.stringify({ a: 1, b: value }, null, 2));
		assert.deepEqual(JSON.parse(out), { a: 1, b: { key: 'b' } });
		// A toJSON that returns undefined leaves the entry out, as JSON.stringify does.
		assert.equal(setIn('{"a": 1}', 'a', { toJSON: () => undefined }), '{}');
	});

	test('handles an empty object and keys with escapes', () => {
		assert.equal(setIn('{}', 'a', 1), '{\n  "a": 1\n}');
		assert.deepEqual(JSON.parse(setIn('{"a\\"b": 1}', 'c', 2)), { 'a"b': 1, c: 2 });
	});

	test('the result always parses', () => {
		const out = setIn('{"a": 1e400, "b": [ ], "c": { }}', 'd', true);
		assert.deepEqual(JSON.parse(out), { a: Number.POSITIVE_INFINITY, b: [], c: {}, d: true });
	});
});

describe('reading and writing', () => {
	test('an absent file reads as empty', () => {
		assert.deepEqual(readLocalEntries(dir), {});
		assert.deepEqual(readdirSync(dir), []);
	});

	test('a file that is not a JSON object is refused by every operation and left unchanged', async () => {
		for (const [text, reason] of [
			['{"a": 1', /is not valid JSON/],
			['', /is not valid JSON/],
			['[]', /must contain a JSON object/],
			['null', /must contain a JSON object/],
			['3', /must contain a JSON object/],
		] as const) {
			writeFileSync(settingsFile, text);
			for (const operation of [
				async () => readLocalEntries(dir),
				async () => readLocalEntryJson(dir, 'a'),
				() => updateLocalEntries(dir, (files) => files.open().set('b', 2)),
				async () => seedLocalEntries(dir, 'b', (files) => files.open().set('b', 2)),
			]) {
				await assert.rejects(operation, (error: unknown) => {
					assert.ok(error instanceof MockDataFileError);
					assert.match(error.message, reason);
					assert.ok(error.message.includes(settingsFile));
					return true;
				});
			}
			assert.equal(settingsText(), text);
			assert.deepEqual(readdirSync(dir), ['settings.json'], 'no lock or temp file is left behind');
		}
	});

	test('one entry reads as its stored text', () => {
		assert.equal(readLocalEntryJson(dir, 'a'), undefined);
		writeFileSync(settingsFile, '{"a": {"n": -0}, "b": 1}');
		assert.equal(readLocalEntryJson(dir, 'a'), '{"n": -0}');
		assert.equal(readLocalEntryJson(dir, 'constructor'), undefined);
	});

	test('two files change in one update, and neither does when one is corrupt', async () => {
		await updateLocalEntries(dir, (files) => {
			files.open().set('token', 'v1');
			files.open(VERSIONS).set('token', ['v1']);
		});
		assert.deepEqual(readLocalEntries(dir), { token: 'v1' });
		assert.deepEqual(readLocalEntries(dir, VERSIONS), { token: ['v1'] });

		writeFileSync(join(dir, VERSIONS), 'not json');
		await assert.rejects(
			() =>
				updateLocalEntries(dir, (files) => {
					files.open().set('token', 'v2');
					files.open(VERSIONS).set('token', ['v2']);
				}),
			MockDataFileError,
		);
		assert.deepEqual(readLocalEntries(dir), { token: 'v1' });
	});

	test('an update that throws writes nothing and releases the lock', async () => {
		await assert.rejects(
			updateLocalEntries(dir, (files) => {
				files.open().set('a', 1);
				throw new Error('stop');
			}),
			/stop/,
		);
		assert.deepEqual(readdirSync(dir), []);
	});

	test('a failed write leaves no temp file and releases the lock', async () => {
		// Renaming a file over a directory fails, after the temp file is written.
		await assert.rejects(
			updateLocalEntries(dir, (files) => {
				files.open().set('a', 1);
				rmSync(settingsFile, { force: true });
				mkdirSync(settingsFile);
			}),
		);
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});

	test('a seed runs only while the key has no entry', () => {
		seedLocalEntries(dir, 'constructor', (files) => files.open().set('constructor', 'first'));
		seedLocalEntries(dir, 'constructor', () => assert.fail('the entry exists'));
		assert.deepEqual(Object.entries(readLocalEntries(dir)), [['constructor', 'first']]);
	});
});

type Child = ChildProcessByStdio<Writable, Readable, null>;

/** Start a child process of this suite and wait for its first line of output. */
async function start(...args: string[]): Promise<Child> {
	const script = fileURLToPath(new URL('./test-support/local-settings-process.js', import.meta.url));
	const child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
	await once(child.stdout, 'data');
	return child;
}

/** Set `key` to `'mine'` from this process. */
const write = (key: string, lockWaitMs?: number) =>
	updateLocalEntries(dir, (files) => files.open().set(key, 'mine'), { lockWaitMs });

/** Assert that a write fails on the lock, names the lock file and leaves the data unchanged. */
async function assertLocked(): Promise<void> {
	const before = settingsText();
	const lock = readFileSync(lockFile, 'utf8');
	await assert.rejects(
		() => write('competitor', 50),
		(error: unknown) => {
			assert.ok(error instanceof MockDataLockError);
			assert.ok(error.message.includes(`delete the lock file ${lockFile}`), error.message);
			return true;
		},
	);
	assert.equal(settingsText(), before);
	assert.equal(readFileSync(lockFile, 'utf8'), lock, 'the lock is left in place');
	assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.json.lock']);
}

describe('locking', () => {
	test('processes writing different keys at once keep every key', async () => {
		const names = ['a', 'b', 'c', 'd', 'e', 'f'];
		const count = 25;
		const writers = await Promise.all(names.map((name) => start('write', dir, name, String(count))));
		const exits = writers.map((writer) => once(writer, 'exit'));
		for (const writer of writers) writer.stdin.end();
		assert.deepEqual(
			(await Promise.all(exits)).map(([code]) => code),
			names.map(() => 0),
		);
		const expected = names.flatMap((name) => Array.from({ length: count }, (_, i) => `${name}-${i}`));
		assert.deepEqual(Object.keys(readLocalEntries(dir)).sort(), expected.sort());
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});

	// A paused process is not dead: it resumes and replaces the file with what it read before. So a
	// waiting process must give up rather than take the lock, however long it has waited.
	test('a paused holder keeps its lock, and both writes survive once it resumes', async () => {
		writeFileSync(settingsFile, '{}');
		const gate = `${dir}.gate`;
		const holder = await start('hold', dir, 'holder', gate);
		const exit = once(holder, 'exit');
		try {
			holder.kill('SIGSTOP');
			await assertLocked();
			writeFileSync(gate, '');
			await assertLocked();
		} finally {
			holder.kill('SIGCONT');
			writeFileSync(gate, '');
			await exit;
			rmSync(gate);
		}
		await write('competitor');
		assert.deepEqual(readLocalEntries(dir), { holder: 'held', competitor: 'mine' });
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});

	/** Leave the lock of a holder that was killed. Returns its owner record. */
	async function killHolder(): Promise<Record<string, unknown>> {
		const holder = await start('hold', dir, 'holder', join(dir, 'never'));
		holder.kill('SIGKILL');
		await once(holder, 'exit');
		return JSON.parse(readFileSync(lockFile, 'utf8'));
	}

	test('processes racing to take over from a killed holder keep every key', async () => {
		const names = ['a', 'b', 'c', 'd', 'e', 'f'];
		const count = 3;
		const expected: string[] = [];
		for (let round = 0; round < 3; round++) {
			await killHolder();
			const writers = await Promise.all(
				names.map((name) => start('write', dir, `${round}${name}`, String(count))),
			);
			const exits = writers.map((writer) => once(writer, 'exit'));
			for (const writer of writers) writer.stdin.end();
			assert.deepEqual(
				(await Promise.all(exits)).map(([code]) => code),
				names.map(() => 0),
			);
			for (const name of names) for (let i = 0; i < count; i++) expected.push(`${round}${name}-${i}`);
		}
		assert.deepEqual(Object.keys(readLocalEntries(dir)).sort(), expected.sort());
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});

	test('a process killed while removing a dead lock does not block the next one', async () => {
		const owner = await killHolder();
		// The removal lock of the dead lock, left by a second process that died too.
		writeFileSync(`${lockFile}.${owner.token}`, JSON.stringify({ ...owner, token: 'second' }));

		await write('next', 1000);
		assert.deepEqual(readLocalEntries(dir), { next: 'mine' });
		assert.deepEqual(readdirSync(dir), ['settings.json']);
	});

	test('a lock whose owner cannot be proven dead is not taken over', async () => {
		writeFileSync(settingsFile, '{"keep": -0}');
		const dead = await killHolder();
		for (const text of [
			'',
			'{"token": "tr',
			'null',
			JSON.stringify({ ...dead, pid: 0 }),
			JSON.stringify({ ...dead, token: '../settings.json' }),
			JSON.stringify({ ...dead, host: 'another-host' }),
			JSON.stringify({ ...dead, pidNamespace: 'pid:[1]' }),
			// The process ID of the dead owner is in use again.
			JSON.stringify({ ...dead, pid: process.pid }),
		]) {
			writeFileSync(lockFile, text);
			await assertLocked();
		}
		// The same record without a change is taken over, so each change above is what stopped it.
		writeFileSync(lockFile, JSON.stringify(dead));
		await write('next', 50);
		assert.equal(settingsText(), '{\n  "keep": -0,\n  "next": "mine"\n}');
	});

	// Copies of the store from different releases lock against each other, so this may not change.
	test('the lock record has the fields of the on-disk protocol', async () => {
		const { token, pid, host, pidNamespace, ...rest } = await killHolder();
		assert.match(String(token), /^[\w-]+$/);
		assert.equal(typeof pid, 'number');
		assert.equal(host, hostname());
		assert.equal(typeof pidNamespace, process.platform === 'linux' ? 'string' : 'undefined');
		assert.deepEqual(rest, {});
	});

	test('a write waits for the lock without blocking the event loop', async () => {
		writeFileSync(lockFile, '');
		const writing = write('waited');
		// Reached only because the call returned while the lock was held.
		rmSync(lockFile);
		await writing;
		assert.deepEqual(readLocalEntries(dir), { waited: 'mine' });
	});
});
