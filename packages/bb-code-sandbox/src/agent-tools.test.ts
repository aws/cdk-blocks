// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** `asAgentTools()` against the local (mock) CodeSandbox: real shell commands and files. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBlocksError, Scope } from '@aws-cdk-blocks/core';
import { CodeSandbox, CodeSandboxErrors } from './index.mock.js';
import type { CodeSandboxAgentToolsOptions, CodeSandboxSession } from './types.js';

type Ctx = { sessionId: string };

let n = 0;
const sandbox = () => new CodeSandbox(new Scope('root'), `cs-tools-${process.pid}-${n++}`);

const rejectsWith = (promise: Promise<unknown>, name: string, message?: RegExp) =>
	assert.rejects(promise, (e: unknown) => {
		assert.ok(isBlocksError(e, name), `expected ${name}, got ${String(e)}`);
		if (message) assert.match((e as Error).message, message);
		return true;
	});

/** A sandbox, an open session with a `repo` directory, and tools rooted at `repo`. */
async function setup(options?: Partial<CodeSandboxAgentToolsOptions<Ctx>>) {
	const sbx = sandbox();
	const session = await sbx.open();
	await session.exec('mkdir -p repo/src');
	const tools = sbx.asAgentTools<Ctx>({
		session: (context) => context.sessionId,
		workingDirectory: 'repo',
		...options,
	});
	const context = { sessionId: session.id };
	return { sbx, session, tools, context };
}

test('runCommand runs in the working directory and returns exit code and output', async () => {
	const { session, tools, context } = await setup();
	try {
		const ok = await tools.runCommand.handler({ input: { command: 'basename "$(pwd)"; echo err 1>&2' }, context });
		assert.deepEqual(ok, { exitCode: 0, output: 'repo\nerr\n', truncated: false, timedOut: false });

		const inSrc = await tools.runCommand.handler({
			input: { command: 'basename "$(pwd)"; exit 4', cwd: 'src' },
			context,
		});
		assert.equal(inSrc.exitCode, 4);
		assert.equal(inSrc.output, 'src\n');

		const slow = await tools.runCommand.handler({ input: { command: 'sleep 5', timeoutSeconds: 1 }, context });
		assert.equal(slow.timedOut, true);
		assert.equal(slow.exitCode, null);
	} finally {
		await session.close();
	}
});

test('runCommand keeps the end of long output', async () => {
	const { session, tools, context } = await setup({ maxOutputChars: 1000 });
	try {
		const result = await tools.runCommand.handler({
			input: { command: 'for i in $(seq 1 500); do echo "line $i"; done' },
			context,
		});
		assert.equal(result.truncated, true);
		assert.equal(result.output.length, 1000);
		assert.ok(result.output.endsWith('line 500\n'));
	} finally {
		await session.close();
	}
});

test('writeFile, readFile and editFile work on files under the working directory', async () => {
	const { session, tools, context } = await setup();
	try {
		const written = await tools.writeFile.handler({
			input: { path: 'src/a.ts', content: 'const a = 1;\nconst b = 1;\n' },
			context,
		});
		assert.deepEqual(written, { path: 'src/a.ts', length: 26 });
		assert.equal(await session.readFile('repo/src/a.ts'), 'const a = 1;\nconst b = 1;\n');

		await tools.editFile.handler({ input: { path: 'src/a.ts', oldText: 'b = 1', newText: "b = '$&'" }, context });
		const read = await tools.readFile.handler({ input: { path: 'src/a.ts' }, context });
		// `$&` stays literal: the replacement is not a pattern.
		assert.deepEqual(read, { content: "const a = 1;\nconst b = '$&';\n", truncated: false });

		await rejectsWith(
			tools.editFile.handler({ input: { path: 'src/a.ts', oldText: 'const', newText: 'let' }, context }),
			CodeSandboxErrors.ValidationFailed,
			/occurs 2 times/,
		);
		await rejectsWith(
			tools.editFile.handler({ input: { path: 'src/a.ts', oldText: 'missing', newText: 'x' }, context }),
			CodeSandboxErrors.ValidationFailed,
			/was not found/,
		);
		await rejectsWith(
			tools.editFile.handler({ input: { path: 'src/none.ts', oldText: 'a', newText: 'b' }, context }),
			CodeSandboxErrors.ValidationFailed,
			/doesn't exist/,
		);
		assert.deepEqual(await tools.readFile.handler({ input: { path: 'src/none.ts' }, context }), {
			content: null,
			truncated: false,
		});
	} finally {
		await session.close();
	}
});

test('readFile keeps the start of a long file', async () => {
	const { session, tools, context } = await setup({ maxOutputChars: 1000 });
	try {
		await session.writeFiles([{ path: 'repo/big.txt', content: `START${'x'.repeat(5000)}` }]);
		const read = await tools.readFile.handler({ input: { path: 'big.txt' }, context });
		assert.equal(read.truncated, true);
		assert.equal(read.content?.length, 1000);
		assert.ok(read.content?.startsWith('START'));
	} finally {
		await session.close();
	}
});

test('paths and working directories outside the working directory are rejected', async () => {
	const { session, tools, context } = await setup();
	try {
		await rejectsWith(
			tools.readFile.handler({ input: { path: '../x' }, context }),
			CodeSandboxErrors.ValidationFailed,
		);
		await rejectsWith(
			tools.writeFile.handler({ input: { path: '/etc/x', content: '' }, context }),
			CodeSandboxErrors.ValidationFailed,
		);
		await rejectsWith(
			tools.runCommand.handler({ input: { command: 'ls', cwd: '../..' }, context }),
			CodeSandboxErrors.ValidationFailed,
		);
	} finally {
		await session.close();
	}
});

test('the session comes from the context: unknown or closed sessions are SessionNotFound', async () => {
	const { session, tools, context } = await setup();
	await session.close();
	await rejectsWith(
		tools.runCommand.handler({ input: { command: 'ls' }, context }),
		CodeSandboxErrors.SessionNotFound,
	);
	await rejectsWith(
		tools.readFile.handler({ input: { path: 'a' }, context: { sessionId: 'mock-unknown' } }),
		CodeSandboxErrors.SessionNotFound,
	);
});

test('the session callback may return an open session, and must return a session or an id', async () => {
	const sbx = sandbox();
	const open = await sbx.open();
	try {
		const direct = sbx.asAgentTools<{ session: CodeSandboxSession }>({ session: (context) => context.session });
		const result = await direct.runCommand.handler({ input: { command: 'echo hi' }, context: { session: open } });
		assert.equal(result.output, 'hi\n');

		const broken = sbx.asAgentTools<Record<string, never>>({ session: () => ({}) as unknown as string });
		await rejectsWith(
			broken.runCommand.handler({ input: { command: 'ls' }, context: {} }),
			CodeSandboxErrors.ValidationFailed,
		);
	} finally {
		await open.close();
	}
});

test('tool definitions: untrusted output, schemas and option validation', () => {
	const sbx = sandbox();
	const tools = sbx.asAgentTools({ session: () => 'x', maxCommandSeconds: 120 });
	for (const tool of Object.values(tools)) {
		assert.equal(tool.untrustedOutput, true);
		assert.ok(tool.description.length > 0);
	}
	assert.equal(tools.runCommand.parameters.safeParse({ command: '   ' }).success, false);
	assert.equal(tools.runCommand.parameters.safeParse({ command: 'ls', timeoutSeconds: 121 }).success, false);
	assert.equal(tools.runCommand.parameters.safeParse({ command: 'ls', timeoutSeconds: 120 }).success, true);

	const invalid = (options: CodeSandboxAgentToolsOptions<unknown>) =>
		assert.throws(
			() => sbx.asAgentTools(options),
			(e: unknown) => isBlocksError(e, CodeSandboxErrors.ValidationFailed),
		);
	invalid({ session: 'x' as unknown as () => string });
	invalid({ session: () => 'x', maxOutputChars: 10 });
	invalid({ session: () => 'x', maxCommandSeconds: 0 });
	invalid({ session: () => 'x', workingDirectory: '../up' });
});
