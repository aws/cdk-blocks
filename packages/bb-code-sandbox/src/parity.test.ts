// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Mock↔AWS parity for CodeSandbox. Each case runs the same input against the
 * mock and against the AWS runtime with the Code Interpreter client stubbed,
 * and checks they agree: the same branded error for invalid input (with no SDK
 * call on the AWS side), and the same result shape for the normal paths. The
 * stub answers the way Code Interpreter answered in a live probe (us-west-2):
 * a terminal that merges stdout and stderr, output only once a task ends, a
 * "not found" tool error for a missing file, 400 "is not active" for a closed
 * session and 404 for an unknown one.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, mock, test } from 'node:test';
import { _resetConfigCache, isBlocksError, Scope } from '@aws-cdk-blocks/core';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { S3Client } from '@aws-sdk/client-s3';
import { CodeSandbox as AwsSandbox } from './index.aws.js';
import { CodeSandboxErrors as BrowserErrors, CodeSandbox as BrowserSandbox } from './index.browser.js';
import { CodeSandboxErrors as CdkErrors } from './index.cdk.js';
import { CodeSandboxErrors, CodeSandbox as MockSandbox } from './index.mock.js';
import { getLocalSandbox } from './local-sandbox.js';
import type { CodeSandboxSession } from './types.js';
import { buildShellCommand, codeInterpreterIdConfigKey } from './validation.js';

type Sent = { command: string; input: any };
type Responder = (sent: Sent) => unknown;

let n = 0;
const uniqueId = () => `cs-parity-${process.pid}-${n++}`;

/** A tool result wrapped in the event stream InvokeCodeInterpreter returns. */
function toolResult(result: unknown) {
	return {
		stream: (async function* () {
			yield { result };
		})(),
	};
}

function sdkError(name: string, message: string, status: number): Error {
	const err = new Error(message);
	err.name = name;
	(err as any).$metadata = { httpStatusCode: status, requestId: 'req-1' };
	return err;
}

/** An AWS sandbox whose client answers through `respond`; every call is recorded. */
function awsSandbox(respond: Responder): { sandbox: AwsSandbox; sent: Sent[] } {
	const id = uniqueId();
	const sandbox = new AwsSandbox(new Scope('root'), id);
	process.env[codeInterpreterIdConfigKey(sandbox.fullId)] = 'ci-test-123';
	const sent: Sent[] = [];
	mock.method(
		BedrockAgentCoreClient.prototype,
		'send',
		async (command: { constructor: { name: string }; input: any }) => {
			const entry = { command: command.constructor.name, input: command.input };
			sent.push(entry);
			return respond(entry);
		},
	);
	return { sandbox, sent };
}

/** The default stub: one open session, tasks that finish on the first poll. */
function happyPath(task: { stdout?: string; stderr?: string; exitCode: number }): Responder {
	return ({ command, input }) => {
		if (command === 'StartCodeInterpreterSessionCommand') {
			return { sessionId: 'sess-1', createdAt: new Date() };
		}
		if (command === 'StopCodeInterpreterSessionCommand') return {};
		const tool = input.name;
		if (tool === 'startCommandExecution')
			return toolResult({ structuredContent: { taskId: 't-1', taskStatus: 'submitted' } });
		if (tool === 'getTask') {
			return toolResult({
				structuredContent: { taskStatus: task.exitCode === 0 ? 'completed' : 'failed', ...task },
			});
		}
		if (tool === 'readFiles') {
			return toolResult({
				content: [
					{
						type: 'text',
						text: `Error executing tool read_files: File ${input.arguments.paths[0]} not found`,
					},
				],
				isError: true,
			});
		}
		return toolResult({ content: [{ type: 'text', text: 'ok' }], isError: false });
	};
}

const mockSandbox = () => new MockSandbox(new Scope('root'), uniqueId());

afterEach(() => mock.restoreAll());

test('isolation: AWS is always isolated; the mock matches what local dev can isolate', async () => {
	const { sandbox } = awsSandbox(happyPath({ exitCode: 0 }));
	assert.deepEqual(await sandbox.isolation(), { isolated: true });
	const local = await getLocalSandbox();
	const isolation = await mockSandbox().isolation();
	assert.equal(isolation.isolated, local.sandboxed);
	if (!isolation.isolated) assert.ok(isolation.reason.length > 0);
});

test('error constants are identical across mock / aws / cdk / browser', async () => {
	const { CodeSandboxErrors: AwsErrors } = await import('./index.aws.js');
	assert.deepEqual(CodeSandboxErrors, AwsErrors);
	assert.deepEqual(CodeSandboxErrors, CdkErrors);
	assert.deepEqual(CodeSandboxErrors, BrowserErrors);
});

test('the browser stub refuses to construct', () => {
	assert.throws(
		() => new BrowserSandbox(),
		(e: unknown) => isBlocksError(e, CodeSandboxErrors.NotSupported),
	);
});

describe('invalid input fails the same way in both runtimes, before any SDK call', () => {
	const cases: [string, (s: CodeSandboxSession) => Promise<unknown>][] = [
		['empty command', (s) => s.exec('  ')],
		['cwd with ..', (s) => s.exec('ls', { cwd: 'a/../..' })],
		['absolute cwd', (s) => s.exec('ls', { cwd: '/tmp' })],
		['bad env name', (s) => s.exec('ls', { env: { '1X': 'y' } })],
		['timeout too long', (s) => s.exec('ls', { timeoutSeconds: 28_801 })],
		['empty file list', (s) => s.writeFiles([])],
		['file path with ..', (s) => s.writeFiles([{ path: '../x', content: 'x' }])],
		['absolute read path', (s) => s.readFile('/etc/passwd')],
	];
	for (const [label, call] of cases) {
		test(label, async () => {
			const local = await mockSandbox().open();
			await assert.rejects(call(local as any), (e: unknown) =>
				isBlocksError(e, CodeSandboxErrors.ValidationFailed),
			);
			await local.close();

			const { sandbox, sent } = awsSandbox(happyPath({ exitCode: 0 }));
			const remote = await sandbox.open();
			const before = sent.length;
			await assert.rejects(call(remote as any), (e: unknown) =>
				isBlocksError(e, CodeSandboxErrors.ValidationFailed),
			);
			assert.equal(sent.length, before, 'no SDK call for invalid input');
		});
	}

	test('open() with an out-of-range timeout', async () => {
		const isValidation = (e: unknown) => isBlocksError(e, CodeSandboxErrors.ValidationFailed);
		await assert.rejects(mockSandbox().open({ timeoutMinutes: 0 }), isValidation);
		const { sandbox, sent } = awsSandbox(happyPath({ exitCode: 0 }));
		await assert.rejects(sandbox.open({ timeoutMinutes: 0 }), isValidation);
		assert.equal(sent.length, 0);
	});
});

test('exec: same command line, exit code and output in both runtimes', async () => {
	const options = { cwd: 'app', env: { NAME: 'x y' } };
	const local = await mockSandbox().open();
	await local.exec('mkdir app');
	const mockResult = await local.exec('echo "hi $NAME"; echo warn 1>&2; exit 2', options);
	await local.close();

	// Code Interpreter puts the merged terminal output in stderr when the command fails.
	const { sandbox, sent } = awsSandbox(happyPath({ stdout: '', stderr: 'hi x y\r\nwarn\r\n', exitCode: 2 }));
	const remote = await sandbox.open();
	const awsResult = await remote.exec('echo "hi $NAME"; echo warn 1>&2; exit 2', options);

	assert.deepEqual({ ...awsResult, durationMs: 0 }, { ...mockResult, durationMs: 0 });
	const start = sent.find((s) => s.input?.name === 'startCommandExecution');
	assert.equal(start?.input.arguments.command, buildShellCommand('echo "hi $NAME"; echo warn 1>&2; exit 2', options));
	assert.equal(start?.input.codeInterpreterIdentifier, 'ci-test-123');
	assert.equal(start?.input.sessionId, 'sess-1');
});

test('exec: the AWS runtime polls until the task ends', async () => {
	let polls = 0;
	const { sandbox } = awsSandbox((sent) => {
		if (sent.input?.name === 'getTask') {
			polls++;
			const done = polls >= 3;
			return toolResult({
				structuredContent: done
					? { taskStatus: 'completed', stdout: 'done\r\n', exitCode: 0 }
					: { taskStatus: 'working' },
			});
		}
		return happyPath({ exitCode: 0 })(sent);
	});
	const result = await (await sandbox.open()).exec('make');
	assert.equal(polls, 3);
	assert.equal(result.output, 'done\n');
	assert.equal(result.exitCode, 0);
});

test('exec: a timeout stops the task and reports timedOut in both runtimes', async () => {
	const local = await mockSandbox().open();
	const mockResult = await local.exec('sleep 30', { timeoutSeconds: 1 });
	await local.close();

	const { sandbox, sent } = awsSandbox((entry) => {
		if (entry.input?.name === 'getTask') return toolResult({ structuredContent: { taskStatus: 'working' } });
		return happyPath({ exitCode: 0 })(entry);
	});
	const awsResult = await (await sandbox.open()).exec('sleep 30', { timeoutSeconds: 1 });
	for (const result of [mockResult, awsResult]) {
		assert.equal(result.timedOut, true);
		assert.equal(result.exitCode, null);
	}
	assert.ok(
		sent.some((s) => s.input?.name === 'stopTask' && s.input.arguments.taskId === 't-1'),
		'stopTask was sent',
	);
});

test('readFile of a missing file is null in both runtimes', async () => {
	const local = await mockSandbox().open();
	assert.equal(await local.readFile('nope.txt'), null);
	await local.close();
	const { sandbox } = awsSandbox(happyPath({ exitCode: 0 }));
	assert.equal(await (await sandbox.open()).readFile('nope.txt'), null);
});

test('readFile returns text and decodes a binary resource', async () => {
	const { sandbox } = awsSandbox((entry) => {
		if (entry.input?.name === 'readFiles') {
			const path = entry.input.arguments.paths[0];
			const resource =
				path === 'a.txt'
					? { uri: 'file:///a.txt', text: 'héllo' }
					: { uri: 'file:///b.bin', blob: new Uint8Array([104, 105]) };
			return toolResult({ content: [{ type: 'resource', resource }], isError: false });
		}
		return happyPath({ exitCode: 0 })(entry);
	});
	const session = await sandbox.open();
	assert.equal(await session.readFile('a.txt'), 'héllo');
	assert.equal(await session.readFile('b.bin'), 'hi');
});

test('writeFiles sends text and binary content', async () => {
	const { sandbox, sent } = awsSandbox(happyPath({ exitCode: 0 }));
	const bytes = new Uint8Array([1, 2]);
	await (await sandbox.open()).writeFiles([
		{ path: 'a.txt', content: 'x' },
		{ path: 'b.bin', content: bytes },
	]);
	const write = sent.find((s) => s.input?.name === 'writeFiles');
	assert.deepEqual(write?.input.arguments.content, [
		{ path: 'a.txt', text: 'x' },
		{ path: 'b.bin', blob: bytes },
	]);
});

test('a tool error on write becomes OperationFailed', async () => {
	const { sandbox } = awsSandbox((entry) => {
		if (entry.input?.name === 'writeFiles')
			return toolResult({ content: [{ type: 'text', text: 'disk full' }], isError: true });
		return happyPath({ exitCode: 0 })(entry);
	});
	await assert.rejects((await sandbox.open()).writeFiles([{ path: 'a', content: 'b' }]), (e: unknown) =>
		isBlocksError(e, CodeSandboxErrors.OperationFailed),
	);
});

test('a closed session is SessionNotFound in both runtimes, and close is idempotent', async () => {
	const local = await mockSandbox().open();
	await local.close();
	await assert.rejects(local.exec('ls'), (e: unknown) => isBlocksError(e, CodeSandboxErrors.SessionNotFound));
	await local.close();

	const { sandbox } = awsSandbox((entry) => {
		if (entry.command === 'InvokeCodeInterpreterCommand') {
			throw sdkError('ValidationException', 'Code interpreter session sess-1 is not active', 400);
		}
		if (entry.command === 'StopCodeInterpreterSessionCommand') {
			throw sdkError('ValidationException', 'Code interpreter session sess-1 is not active', 400);
		}
		return happyPath({ exitCode: 0 })(entry);
	});
	const remote = await sandbox.open();
	await assert.rejects(remote.exec('ls'), (e: unknown) => {
		assert.ok(isBlocksError(e, CodeSandboxErrors.SessionNotFound));
		assert.equal((e as { $metadata?: unknown }).$metadata, undefined, 'no SDK metadata on the error');
		return true;
	});
	await remote.close();
});

test('closing a session twice is a no-op when Code Interpreter answers 409 already terminated', async () => {
	const { sandbox } = awsSandbox((entry) => {
		if (entry.command === 'StopCodeInterpreterSessionCommand') {
			throw sdkError('ConflictException', 'Session already terminated: sess-1', 409);
		}
		if (entry.command === 'InvokeCodeInterpreterCommand') {
			throw sdkError('ConflictException', 'Session already terminated: sess-1', 409);
		}
		return happyPath({ exitCode: 0 })(entry);
	});
	const remote = await sandbox.open();
	await remote.close();
	await remote.close();
	await assert.rejects(remote.exec('ls'), (e: unknown) => isBlocksError(e, CodeSandboxErrors.SessionNotFound));
});

test('attach: unknown or ended sessions are null in both runtimes', async () => {
	assert.equal(await mockSandbox().attach('unknown-session'), null);
	const notFound = awsSandbox(() => {
		throw sdkError('ResourceNotFoundException', 'Session not found', 404);
	});
	assert.equal(await notFound.sandbox.attach('unknown-session'), null);

	const terminated = awsSandbox(() => ({ status: 'TERMINATED', createdAt: new Date(), sessionTimeoutSeconds: 900 }));
	assert.equal(await terminated.sandbox.attach('sess-1'), null);
});

test('attach: a ready session keeps its expiry', async () => {
	const createdAt = new Date(Date.now() - 60_000);
	const { sandbox, sent } = awsSandbox(() => ({ status: 'READY', createdAt, sessionTimeoutSeconds: 900 }));
	const session = await sandbox.attach('sess-1');
	assert.ok(session);
	assert.equal(session.expiresAt, new Date(createdAt.getTime() + 900_000).toISOString());
	assert.deepEqual(sent[0].input, { codeInterpreterIdentifier: 'ci-test-123', sessionId: 'sess-1' });
});

test('open: the session timeout reaches the SDK in seconds', async () => {
	const local = await new MockSandbox(new Scope('root'), uniqueId(), { sessionTimeoutMinutes: 20 }).open();
	await local.close();
	const { sandbox, sent } = awsSandbox(happyPath({ exitCode: 0 }));
	await sandbox.open({ timeoutMinutes: 45 });
	assert.equal(sent[0].input.sessionTimeoutSeconds, 2700);
	assert.equal(sent[0].input.codeInterpreterIdentifier, 'ci-test-123');
});

test('AWS: a missing interpreter id is NotSupported, not a crash at construction', async () => {
	const sandbox = new AwsSandbox(new Scope('root'), uniqueId());
	await assert.rejects(sandbox.open(), (e: unknown) => isBlocksError(e, CodeSandboxErrors.NotSupported));
});

test('AWS: a missing interpreter id reloads the config once, for a compute that started with an older config', async () => {
	const { sandbox, sent } = awsSandbox(happyPath({ exitCode: 0 }));
	const key = codeInterpreterIdConfigKey(sandbox.fullId);
	delete process.env[key];
	// The config file now has the id: the compute's copy was loaded before this deploy uploaded it.
	let reads = 0;
	mock.method(S3Client.prototype, 'send', async () => {
		reads++;
		return { Body: { transformToString: async () => JSON.stringify({ [key]: 'ci-from-config' }) } };
	});
	_resetConfigCache();
	process.env.BLOCKS_CONFIG_BUCKET = 'config-bucket';
	process.env.BLOCKS_CONFIG_KEY = 'blocks-config.json';
	try {
		const session = await sandbox.open();
		await session.close();
		assert.equal(reads, 1);
		assert.equal(sent[0].input.codeInterpreterIdentifier, 'ci-from-config');
	} finally {
		delete process.env.BLOCKS_CONFIG_BUCKET;
		delete process.env.BLOCKS_CONFIG_KEY;
		delete process.env[key];
		_resetConfigCache();
	}
});
