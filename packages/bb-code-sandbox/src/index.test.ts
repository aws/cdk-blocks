// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** Behaviour of the local (mock) CodeSandbox: sessions, commands, files and errors. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBlocksError, Scope } from '@aws-cdk-blocks/core';
import { CodeSandbox, CodeSandboxErrors } from './index.mock.js';

let n = 0;
const sandbox = (options?: ConstructorParameters<typeof CodeSandbox>[2]) =>
	new CodeSandbox(new Scope('root'), `cs-test-${process.pid}-${n++}`, options);

const rejectsWith = (promise: Promise<unknown>, name: string) =>
	assert.rejects(promise, (e: unknown) => isBlocksError(e, name));

test('exec returns the exit code and the combined output', async () => {
	await sandbox().withSession(async (session) => {
		const ok = await session.exec('echo out; echo err 1>&2');
		assert.equal(ok.exitCode, 0);
		assert.equal(ok.output, 'out\nerr\n');
		assert.equal(ok.timedOut, false);
		assert.equal(ok.outputTruncated, false);
		assert.ok(ok.durationMs >= 0);

		const failed = await session.exec('echo nope; exit 3');
		assert.equal(failed.exitCode, 3);
		assert.equal(failed.output, 'nope\n');
	});
});

test('cwd and env apply to one command only', async () => {
	await sandbox().withSession(async (session) => {
		await session.exec('mkdir -p app/src');
		const inDir = await session.exec('pwd; echo "$GREETING"', { cwd: 'app/src', env: { GREETING: "it's me" } });
		assert.match(inDir.output, /\/app\/src\nit's me\n$/);
		const next = await session.exec('echo "[$GREETING]"; basename "$(pwd)"');
		assert.equal(next.output, '[]\nhome\n');
	});
});

test("commands don't see the dev server's environment", async () => {
	process.env.CODE_SANDBOX_TEST_SECRET = 'do-not-leak';
	try {
		await sandbox().withSession(async (session) => {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a JS template.
			const result = await session.exec('echo "${CODE_SANDBOX_TEST_SECRET:-unset}"');
			assert.equal(result.output, 'unset\n');
		});
	} finally {
		delete process.env.CODE_SANDBOX_TEST_SECRET;
	}
});

test('a command past timeoutSeconds is stopped', async () => {
	await sandbox().withSession(async (session) => {
		const result = await session.exec('echo started; sleep 30', { timeoutSeconds: 1 });
		assert.equal(result.timedOut, true);
		assert.equal(result.exitCode, null);
		assert.ok(result.durationMs < 10_000);
	});
});

test('stdin is empty, so a command that waits for input ends at once', async () => {
	await sandbox().withSession(async (session) => {
		const result = await session.exec('if read -r line; then echo "got $line"; else echo "end of input"; fi', {
			timeoutSeconds: 5,
		});
		assert.equal(result.timedOut, false);
		assert.equal(result.output, 'end of input\n');
	});
});

test('long output keeps only its last 1 MiB', async () => {
	await sandbox().withSession(async (session) => {
		const result = await session.exec("head -c 1100000 /dev/zero | tr '\\0' a; echo END");
		assert.equal(result.outputTruncated, true);
		assert.equal(result.output.length, 1024 * 1024);
		assert.ok(result.output.endsWith('aEND\n'));
	});
});

test('writeFiles and readFile round-trip text and create directories', async () => {
	await sandbox().withSession(async (session) => {
		await session.writeFiles([
			{ path: 'src/index.js', content: 'console.log("héllo")' },
			{ path: 'data/raw.bin', content: new Uint8Array([104, 105]) },
		]);
		assert.equal(await session.readFile('src/index.js'), 'console.log("héllo")');
		assert.equal(await session.readFile('data/raw.bin'), 'hi');
		assert.equal((await session.exec('node src/index.js')).output, 'héllo\n');
		assert.equal(await session.readFile('missing.txt'), null);
	});
});

test('invalid input fails with ValidationFailed', async () => {
	await sandbox().withSession(async (session) => {
		const V = CodeSandboxErrors.ValidationFailed;
		await rejectsWith(session.exec(''), V);
		await rejectsWith(session.exec('ls', { cwd: '../outside' }), V);
		await rejectsWith(session.exec('ls', { cwd: '/etc' }), V);
		await rejectsWith(session.exec('ls', { env: { 'BAD-NAME': 'x' } }), V);
		await rejectsWith(session.exec('ls', { timeoutSeconds: 0 }), V);
		await rejectsWith(session.writeFiles([]), V);
		await rejectsWith(session.writeFiles([{ path: 'a/../../b', content: 'x' }]), V);
		await rejectsWith(session.readFile('/etc/passwd'), V);
	});
	await rejectsWith(sandbox().open({ timeoutMinutes: 481 }), CodeSandboxErrors.ValidationFailed);
	await rejectsWith(sandbox().attach('not a valid id!'), CodeSandboxErrors.ValidationFailed);
	assert.throws(
		() => sandbox({ sessionTimeoutMinutes: 1.5 }),
		(e: unknown) => isBlocksError(e, CodeSandboxErrors.ValidationFailed),
	);
});

test('a closed session is gone: SessionNotFound, attach returns null, close again is a no-op', async () => {
	const box = sandbox();
	const session = await box.open();
	await session.writeFiles([{ path: 'a.txt', content: 'a' }]);
	await session.close();
	await rejectsWith(session.exec('ls'), CodeSandboxErrors.SessionNotFound);
	await rejectsWith(session.readFile('a.txt'), CodeSandboxErrors.SessionNotFound);
	assert.equal(await box.attach(session.id), null);
	await session.close();
});

test('attach returns an open session with its files and expiry', async () => {
	const box = sandbox({ sessionTimeoutMinutes: 5 });
	const session = await box.open();
	try {
		await session.writeFiles([{ path: 'state.txt', content: 'kept' }]);
		const again = await box.attach(session.id);
		assert.ok(again);
		assert.equal(again.id, session.id);
		assert.equal(again.expiresAt, session.expiresAt);
		assert.equal(await again.readFile('state.txt'), 'kept');
		const ms = Date.parse(session.expiresAt) - Date.now();
		assert.ok(ms > 4 * 60_000 && ms <= 5 * 60_000);
		assert.equal(await box.attach('mock-unknown'), null);
	} finally {
		await session.close();
	}
});

test('withSession closes the session when the callback throws', async () => {
	const box = sandbox();
	let id = '';
	await assert.rejects(
		box.withSession(async (session) => {
			id = session.id;
			throw new Error('boom');
		}),
		/boom/,
	);
	assert.equal(await box.attach(id), null);
});
