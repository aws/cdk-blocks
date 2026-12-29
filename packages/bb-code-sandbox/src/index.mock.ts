// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ScopeParent } from '@aws-cdk-blocks/core';
import { blocksError, registerSdkIdentifiers, Scope } from '@aws-cdk-blocks/core';
import { assertNotMockInDeployedEnv, getMockDataDir } from '@aws-cdk-blocks/core/bb-utils';
import { createAgentTools } from './agent-tools.js';
import { CodeSandboxErrors } from './errors.js';
import { getLocalSandbox, type LocalSandbox } from './local-sandbox.js';
import type {
	CodeSandboxAgentTools,
	CodeSandboxAgentToolsOptions,
	CodeSandboxNetwork,
	CodeSandboxOptions,
	CodeSandboxSession,
	ExecOptions,
	ExecResult,
	OpenSessionOptions,
	SandboxFile,
	SandboxIsolation,
} from './types.js';
import {
	buildShellCommand,
	finishOutput,
	MAX_OUTPUT_CHARS,
	resolveSessionTimeoutMinutes,
	validateExec,
	validateFiles,
	validatePath,
	validateSandboxOptions,
	validateSessionId,
} from './validation.js';
import { BB_NAME, BB_VERSION } from './version.js';

// Fail closed if this mock entry loads in a deployed env — see assertNotMockInDeployedEnv.
assertNotMockInDeployedEnv('@aws-cdk-blocks/bb-code-sandbox');

// ── Public types + errors ────────────────────────────────────────────────────
export { CodeSandboxErrors } from './errors.js';
export type {
	CodeSandboxAgentTool,
	CodeSandboxAgentTools,
	CodeSandboxAgentToolsOptions,
	CodeSandboxNetwork,
	CodeSandboxOptions,
	CodeSandboxSession,
	ExecOptions,
	ExecResult,
	OpenSessionOptions,
	ReadFileToolResult,
	RunCommandToolResult,
	SandboxFile,
	SandboxIsolation,
	WriteFileToolResult,
} from './types.js';

/** What the mock keeps on disk per session, so `attach()` works across processes. */
interface MockSessionMeta {
	expiresAt: string;
	closed: boolean;
}

let warned = false;
/**
 * The mock runs commands as child processes on the developer's machine. With
 * `@anthropic-ai/sandbox-runtime` they run OS-sandboxed; without it they get no
 * isolation and no network limit. Say which, once per process.
 */
function warnOnce(sandbox: LocalSandbox): void {
	if (warned) return;
	warned = true;
	if (sandbox.sandboxed) {
		console.info(
			"[CodeSandbox] Local dev runs sandbox commands on this machine under @anthropic-ai/sandbox-runtime: no reads in your home directory outside the session, writes only in the session, and no network unless `network` is `public`, which reaches only common package registries and git hosts. The tools are this machine's, not the deployed sandbox's.",
		);
		return;
	}
	console.warn(
		`[CodeSandbox] Local dev runs sandbox commands as processes on this machine, without isolation or a network limit (${sandbox.reason}). Only the deployed app runs them in an isolated sandbox.`,
	);
}

/** A branded error with a stable message; the raw error stays on a non-enumerable `cause` for server logs. */
function operationFailed(message: string, cause: unknown): Error {
	const err = blocksError(CodeSandboxErrors.OperationFailed, message);
	Object.defineProperty(err, 'cause', { value: cause, enumerable: false });
	return err;
}

function sessionNotFound(id: string): Error {
	return blocksError(CodeSandboxErrors.SessionNotFound, `Session '${id}' doesn't exist, was closed, or has expired.`);
}

/** One local session: a directory with a `home/` the commands run in and a `meta.json`. */
class MockSession implements CodeSandboxSession {
	readonly #dir: string;
	readonly #home: string;
	readonly #tmp: string;
	readonly #network: CodeSandboxNetwork;

	constructor(
		dir: string,
		readonly id: string,
		readonly expiresAt: string,
		network: CodeSandboxNetwork,
	) {
		this.#dir = dir;
		this.#home = join(dir, 'home');
		this.#tmp = join(dir, 'tmp');
		this.#network = network;
	}

	async #assertOpen(): Promise<void> {
		const meta = await readMeta(this.#dir);
		if (!meta || meta.closed || Date.parse(meta.expiresAt) <= Date.now()) throw sessionNotFound(this.id);
	}

	async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		const timeoutSeconds = validateExec(command, options);
		await this.#assertOpen();
		const shellCommand = buildShellCommand(command, options);
		const sandbox = await getLocalSandbox();
		await mkdir(this.#tmp, { recursive: true });
		let wrapped: { command: string; release(): void } = { command: shellCommand, release: () => {} };
		if (sandbox.sandboxed) {
			try {
				wrapped = await sandbox.wrap(shellCommand, { home: this.#home, tmp: this.#tmp }, this.#network);
			} catch (err) {
				throw operationFailed('Could not start the command in the local sandbox.', err);
			}
		}
		const started = Date.now();
		return new Promise<ExecResult>((resolve, reject) => {
			// A minimal environment: like the deployed sandbox, the command sees no
			// AWS credentials or other variables of the dev server's process.
			const child = spawn('/bin/sh', ['-c', wrapped.command], {
				cwd: this.#home,
				env: {
					PATH: process.env.PATH ?? '/usr/bin:/bin',
					HOME: this.#home,
					TMPDIR: this.#tmp,
					LANG: 'C.UTF-8',
				},
				// Own process group, so a timeout can stop the command and its children.
				detached: true,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			let output = '';
			const append = (chunk: Buffer) => {
				output += chunk.toString('utf8');
				// Keep memory bounded on a chatty command; finishOutput keeps the tail.
				if (output.length > 2 * MAX_OUTPUT_CHARS) output = output.slice(-(MAX_OUTPUT_CHARS + 1));
			};
			child.stdout.on('data', append);
			child.stderr.on('data', append);
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				try {
					process.kill(-(child.pid ?? 0), 'SIGKILL');
				} catch {
					child.kill('SIGKILL');
				}
			}, timeoutSeconds * 1000);
			child.on('error', (err) => {
				clearTimeout(timer);
				wrapped.release();
				reject(operationFailed('Could not start the command.', err));
			});
			child.on('close', (code) => {
				clearTimeout(timer);
				wrapped.release();
				resolve(
					finishOutput(output, {
						exitCode: timedOut ? null : (code ?? null),
						timedOut,
						durationMs: Date.now() - started,
					}),
				);
			});
		});
	}

	async writeFiles(files: SandboxFile[]): Promise<void> {
		validateFiles(files);
		await this.#assertOpen();
		for (const file of files) {
			const target = join(this.#home, file.path);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, file.content);
		}
	}

	async readFile(path: string): Promise<string | null> {
		validatePath(path);
		await this.#assertOpen();
		try {
			return await readFile(join(this.#home, path), 'utf8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw operationFailed(`Could not read '${path}'.`, err);
		}
	}

	async close(): Promise<void> {
		const meta = await readMeta(this.#dir);
		if (!meta || meta.closed) return;
		await writeMeta(this.#dir, { ...meta, closed: true });
		await rm(this.#home, { recursive: true, force: true });
		await rm(this.#tmp, { recursive: true, force: true });
	}
}

async function readMeta(dir: string): Promise<MockSessionMeta | null> {
	try {
		return JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as MockSessionMeta;
	} catch {
		return null;
	}
}

async function writeMeta(dir: string, meta: MockSessionMeta): Promise<void> {
	await writeFile(join(dir, 'meta.json'), JSON.stringify(meta));
}

/**
 * Run untrusted code — commands, builds, tests, scripts — in an isolated,
 * short-lived sandbox, backed by Amazon Bedrock AgentCore Code Interpreter.
 *
 * Each `open()` starts a **session**: an isolated machine (Amazon Linux 2023,
 * ARM64) with Node.js and Python, its own file system, and no AWS credentials.
 * Run shell commands in it, write and read files, and close it when done. A
 * session ends at its timeout (15 minutes by default, at most 8 hours) and its
 * files are discarded.
 *
 * Code in a session can't reach your app's resources: it runs outside your
 * Lambda or container, without the app's IAM role, secrets or environment.
 * Network access is off unless you set `network: 'public'`.
 *
 * This is the **local-dev / test** implementation (the `default` + `types`
 * export). Locally, commands run as processes on your machine in a directory
 * under `.cdk-blocks/local/data/`. With the optional
 * `@anthropic-ai/sandbox-runtime` package (and on Linux, bubblewrap, socat and
 * ripgrep) they run OS-sandboxed: no reads in your home directory outside the
 * session, writes only in the session, and the `network` setting enforced.
 * Without it they run **without isolation**, so only run code you trust in
 * local dev.
 *
 * **When to use:** an agent tool that runs code it wrote, building and testing a
 * repository an agent changed, running a user-supplied script, data analysis
 * on uploaded files.
 *
 * **When NOT to use:** your own trusted background work (use `AsyncJob` or a
 * container `Compute`); long-running services; workloads that need Docker,
 * root, system packages or more than about 9 GB of disk.
 *
 * **Best practices:**
 * - Give the sandbox source code and data, never secrets: everything in a
 *   session is readable by the code it runs. Do git pushes and API calls with
 *   credentials outside the sandbox, in your own code.
 * - Keep `network: 'none'` unless the workload needs to download packages.
 * - Close sessions in a `finally`, or use `withSession()`.
 *
 * @example
 * ```typescript
 * const sandbox = new CodeSandbox(scope, 'sandbox', { network: 'public' });
 *
 * const result = await sandbox.withSession(async session => {
 *   await session.writeFiles([{ path: 'app/index.js', content: 'console.log(6 * 7)' }]);
 *   return session.exec('node index.js', { cwd: 'app' });
 * });
 * result.exitCode; // 0
 * result.output;   // '42\n'
 * ```
 */
export class CodeSandbox extends Scope {
	readonly #sessionTimeoutMinutes: number | undefined;
	readonly #network: CodeSandboxNetwork;
	readonly #root: string;

	constructor(scope: ScopeParent, id: string, options?: CodeSandboxOptions) {
		super(id, { parent: scope, bbName: BB_NAME, bbVersion: BB_VERSION });
		validateSandboxOptions(options);
		this.#sessionTimeoutMinutes = options?.sessionTimeoutMinutes;
		this.#network = options?.network ?? 'none';
		registerSdkIdentifiers(this.fullId, { codeInterpreterId: `mock-${this.fullId}` });
		this.#root = join(getMockDataDir(this), 'sessions');
	}

	/**
	 * Start a new session.
	 *
	 * @param options - The session's timeout.
	 * @returns The open session. Close it with `session.close()` when done.
	 * @throws {CodeSandboxErrors.ValidationFailed} If `timeoutMinutes` is not a whole number from 1 to 480.
	 *
	 * @example
	 * ```typescript
	 * const session = await sandbox.open({ timeoutMinutes: 30 });
	 * try {
	 *   const { exitCode, output } = await session.exec('python3 --version');
	 * } finally {
	 *   await session.close();
	 * }
	 * ```
	 */
	async open(options?: OpenSessionOptions): Promise<CodeSandboxSession> {
		const minutes = resolveSessionTimeoutMinutes(options?.timeoutMinutes, this.#sessionTimeoutMinutes);
		warnOnce(await getLocalSandbox());
		const id = `mock-${randomUUID()}`;
		const dir = join(this.#root, id);
		await mkdir(join(dir, 'home'), { recursive: true });
		const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
		await writeMeta(dir, { expiresAt, closed: false });
		return new MockSession(dir, id, expiresAt, this.#network);
	}

	/**
	 * Get a session that was opened earlier, for example by another request or a
	 * previous step of a job.
	 *
	 * @param sessionId - The `id` of the session.
	 * @returns The session, or `null` when it doesn't exist, was closed or has expired.
	 * @throws {CodeSandboxErrors.ValidationFailed} If `sessionId` is not a valid id.
	 */
	async attach(sessionId: string): Promise<CodeSandboxSession | null> {
		validateSessionId(sessionId);
		const dir = join(this.#root, sessionId);
		const meta = await readMeta(dir);
		if (!meta || meta.closed || Date.parse(meta.expiresAt) <= Date.now()) return null;
		return new MockSession(dir, sessionId, meta.expiresAt, this.#network);
	}

	/**
	 * Open a session, run `fn` with it, and close it afterwards, also when `fn` throws.
	 *
	 * @param fn - Work to do in the session. Its return value is returned.
	 * @param options - The session's timeout.
	 * @throws {CodeSandboxErrors.ValidationFailed} If `timeoutMinutes` is invalid.
	 *
	 * @example
	 * ```typescript
	 * const tests = await sandbox.withSession(s => s.exec('npm test'), { timeoutMinutes: 30 });
	 * ```
	 */
	async withSession<T>(fn: (session: CodeSandboxSession) => Promise<T>, options?: OpenSessionOptions): Promise<T> {
		const session = await this.open(options);
		try {
			return await fn(session);
		} finally {
			await session.close();
		}
	}

	/**
	 * Whether this sandbox runs commands isolated from the machine. On AWS, always. On the local
	 * development server, only when `@anthropic-ai/sandbox-runtime` and its system tools are
	 * installed; otherwise `reason` says what is missing. The Agent block uses this to refuse
	 * skill scripts it can't isolate.
	 *
	 * @example
	 * ```typescript
	 * const isolation = await sandbox.isolation();
	 * if (!isolation.isolated) console.warn(isolation.reason);
	 * ```
	 */
	async isolation(): Promise<SandboxIsolation> {
		const local = await getLocalSandbox();
		return local.sandboxed ? { isolated: true } : { isolated: false, reason: local.reason };
	}

	/**
	 * Tools that let an Agent work in a sandbox session: `runCommand`, `readFile`, `writeFile`
	 * and `editFile`. Pass each one to the `tool()` factory in the Agent's `tools` callback.
	 *
	 * The session comes from the agent's per-call tool context through `options.session`, never
	 * from the model, so a model can only use the session your code gave the task. The tools
	 * mark their results as untrusted: command output and file contents come from the code in
	 * the sandbox. They don't ask for approval: everything they do stays inside the session.
	 * Keep side effects outside the sandbox (a git push, a pull request) in your own tools.
	 *
	 * @param options - How to find the session for a call, the working directory and output limits.
	 * @returns The four tool definitions, keyed by their suggested tool names.
	 * @throws {CodeSandboxErrors.ValidationFailed} If `session` is not a function or a limit is out of range.
	 *
	 * @example
	 * ```typescript
	 * const sandbox = new CodeSandbox(scope, 'sandbox', { network: 'public' });
	 * const sandboxTools = sandbox.asAgentTools<{ sandboxSessionId: string }>({
	 *   session: (context) => context.sandboxSessionId,
	 *   workingDirectory: 'repo',
	 * });
	 *
	 * const coder = new Agent(scope, 'coder', {
	 *   systemPrompt: 'Fix the failing tests in the repository.',
	 *   toolContextSchema: z.object({ sandboxSessionId: z.string() }),
	 *   tools: (tool) => ({
	 *     runCommand: tool(sandboxTools.runCommand),
	 *     readFile: tool(sandboxTools.readFile),
	 *     writeFile: tool(sandboxTools.writeFile),
	 *     editFile: tool(sandboxTools.editFile),
	 *   }),
	 * });
	 *
	 * // In a request or job: open a session, put the code in it, and hand its id to the agent.
	 * const session = await sandbox.open({ timeoutMinutes: 60 });
	 * await session.writeFiles([{ path: 'repo/package.json', content: packageJson }]);
	 * await coder.stream('Make `npm test` pass.', { context: { sandboxSessionId: session.id } });
	 * ```
	 */
	asAgentTools<TContext = Record<string, any>>(
		options: CodeSandboxAgentToolsOptions<TContext>,
	): CodeSandboxAgentTools<TContext> {
		return createAgentTools((sessionId) => this.attach(sessionId), options);
	}
}
