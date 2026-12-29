// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ScopeParent } from '@aws-cdk-blocks/core';
import { blocksError, installClientUserAgent, registerSdkIdentifiers, Scope } from '@aws-cdk-blocks/core';
import { refreshConfig } from '@aws-cdk-blocks/core/internal';
import {
	BedrockAgentCoreClient,
	type CodeInterpreterResult,
	GetCodeInterpreterSessionCommand,
	InvokeCodeInterpreterCommand,
	type InvokeCodeInterpreterCommandOutput,
	StartCodeInterpreterSessionCommand,
	StopCodeInterpreterSessionCommand,
	type ToolArguments,
	type ToolName,
} from '@aws-sdk/client-bedrock-agentcore';
import { createAgentTools } from './agent-tools.js';
import { CodeSandboxErrors } from './errors.js';
import type {
	CodeSandboxAgentTools,
	CodeSandboxAgentToolsOptions,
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
	codeInterpreterIdConfigKey,
	finishOutput,
	resolveSessionTimeoutMinutes,
	validateExec,
	validateFiles,
	validatePath,
	validateSandboxOptions,
	validateSessionId,
} from './validation.js';
import { BB_NAME, BB_VERSION } from './version.js';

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

/** getTask poll delays in ms; the last one repeats. getTask returns output only once the task ends. */
const POLL_DELAYS_MS = [200, 300, 500, 1000, 1000, 2000];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The text of a tool result's content blocks, for error messages. */
function resultText(result: CodeInterpreterResult | undefined): string {
	return (result?.content ?? [])
		.map((block) => block.text ?? '')
		.join('\n')
		.trim();
}

/**
 * A branded error with a stable message. The tool's own text stays on a
 * non-enumerable `cause` for server logs, so service wording doesn't cross the wire.
 */
function operationFailed(message: string, result: CodeInterpreterResult | undefined): Error {
	const err = blocksError(CodeSandboxErrors.OperationFailed, message);
	Object.defineProperty(err, 'cause', { value: resultText(result), enumerable: false });
	return err;
}

/** What a session needs from its sandbox, without exposing the client publicly. */
interface SessionContext {
	client: BedrockAgentCoreClient;
	interpreterId: string;
}

/** One Code Interpreter session. */
class AwsSession implements CodeSandboxSession {
	readonly #ctx: SessionContext;

	constructor(
		ctx: SessionContext,
		readonly id: string,
		readonly expiresAt: string,
	) {
		this.#ctx = ctx;
	}

	/**
	 * Call one Code Interpreter tool and return its result. A session that is
	 * unknown (404) or no longer active (400 "is not active") becomes
	 * `SessionNotFound`, matching the mock.
	 */
	async #invoke(name: ToolName, args: ToolArguments): Promise<CodeInterpreterResult> {
		let response: InvokeCodeInterpreterCommandOutput;
		try {
			response = await this.#ctx.client.send(
				new InvokeCodeInterpreterCommand({
					codeInterpreterIdentifier: this.#ctx.interpreterId,
					sessionId: this.id,
					name,
					arguments: args,
				}),
			);
		} catch (err) {
			const e = err as { name?: string; message?: string };
			if (
				e.name === 'ResourceNotFoundException' ||
				(e.name === 'ValidationException' && /not active/i.test(e.message ?? '')) ||
				(e.name === 'ConflictException' && /terminated/i.test(e.message ?? ''))
			) {
				throw blocksError(
					CodeSandboxErrors.SessionNotFound,
					`Session '${this.id}' doesn't exist, was closed, or has expired.`,
				);
			}
			throw err;
		}
		let result: CodeInterpreterResult | undefined;
		for await (const event of response.stream ?? []) {
			if (event.result) result = event.result;
		}
		if (!result)
			throw blocksError(CodeSandboxErrors.OperationFailed, `Code Interpreter returned no result for ${name}.`);
		return result;
	}

	async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
		const timeoutSeconds = validateExec(command, options);
		const started = Date.now();
		// A background task, not `executeCommand`: no request has to stay open for
		// a long build, and the task can be stopped at the timeout.
		const startResult = await this.#invoke('startCommandExecution', {
			command: buildShellCommand(command, options),
		});
		const taskId = startResult.structuredContent?.taskId;
		if (!taskId) {
			throw operationFailed('Could not start the command.', startResult);
		}
		for (let attempt = 0; ; attempt++) {
			const elapsed = Date.now() - started;
			if (elapsed >= timeoutSeconds * 1000) {
				await this.#invoke('stopTask', { taskId }).catch(() => undefined);
				return finishOutput('', { exitCode: null, timedOut: true, durationMs: Date.now() - started });
			}
			const delay = POLL_DELAYS_MS[Math.min(attempt, POLL_DELAYS_MS.length - 1)];
			await sleep(Math.min(delay, timeoutSeconds * 1000 - elapsed));
			const task = (await this.#invoke('getTask', { taskId })).structuredContent;
			const status = task?.taskStatus;
			if (status === 'submitted' || status === 'working') continue;
			// Code Interpreter's terminal merges the streams and puts the result in
			// stdout on success and stderr on failure; with `2>&1` one of them is empty.
			return finishOutput(`${task?.stdout ?? ''}${task?.stderr ?? ''}`, {
				exitCode: task?.exitCode ?? null,
				timedOut: false,
				durationMs: Date.now() - started,
			});
		}
	}

	async writeFiles(files: SandboxFile[]): Promise<void> {
		validateFiles(files);
		const result = await this.#invoke('writeFiles', {
			content: files.map((file) =>
				typeof file.content === 'string'
					? { path: file.path, text: file.content }
					: { path: file.path, blob: file.content },
			),
		});
		if (result.isError) throw operationFailed('Could not write the files.', result);
	}

	async readFile(path: string): Promise<string | null> {
		validatePath(path);
		const result = await this.#invoke('readFiles', { paths: [path] });
		if (result.isError) {
			const text = resultText(result);
			if (/not found/i.test(text)) return null;
			throw operationFailed(`Could not read '${path}'.`, result);
		}
		const resource = result.content?.find((block) => block.resource)?.resource;
		if (resource?.text !== undefined) return resource.text;
		if (resource?.blob !== undefined) return new TextDecoder().decode(resource.blob);
		return '';
	}

	async close(): Promise<void> {
		try {
			await this.#ctx.client.send(
				new StopCodeInterpreterSessionCommand({
					codeInterpreterIdentifier: this.#ctx.interpreterId,
					sessionId: this.id,
				}),
			);
		} catch (err) {
			const name = (err as { name?: string }).name;
			// Already gone: closing is idempotent, as in the mock.
			// Code Interpreter answers a second stop with 409 "Session already terminated".
			if (name === 'ResourceNotFoundException' || name === 'ValidationException' || name === 'ConflictException')
				return;
			throw err;
		}
	}
}

/**
 * See `index.mock.ts` for the authoritative JSDoc — the public surface must be
 * identical. This is the **deployed runtime** (`aws-runtime` export): sessions
 * run in Amazon Bedrock AgentCore Code Interpreter.
 */
export class CodeSandbox extends Scope {
	readonly bbName = BB_NAME;
	readonly #sessionTimeoutMinutes: number | undefined;
	readonly #client: BedrockAgentCoreClient;

	constructor(scope: ScopeParent, id: string, options?: CodeSandboxOptions) {
		super(id, { parent: scope, bbName: BB_NAME, bbVersion: BB_VERSION });
		validateSandboxOptions(options);
		this.#sessionTimeoutMinutes = options?.sessionTimeoutMinutes;
		registerSdkIdentifiers(this.fullId, {});
		this.#client = new BedrockAgentCoreClient({ customUserAgent: this.buildUserAgentChain() });
		installClientUserAgent(this.#client);
	}

	/**
	 * The Code Interpreter id the CDK layer registered. Resolved at call time, so
	 * constructing a CodeSandbox where the config isn't present (synth, client
	 * generation) never throws.
	 *
	 * The config file is uploaded by a deployment that is not ordered before the
	 * compute, so a compute that started during the deploy that added this
	 * sandbox can hold the previous deploy's config, which has no id yet. A
	 * missing id therefore reloads the config once (shared and rate limited per
	 * process) before failing.
	 */
	async #context(): Promise<SessionContext> {
		const key = codeInterpreterIdConfigKey(this.fullId);
		let interpreterId = process.env[key];
		if (!interpreterId && (await refreshConfig().catch(() => false))) interpreterId = process.env[key];
		if (!interpreterId) {
			throw blocksError(
				CodeSandboxErrors.NotSupported,
				`CodeSandbox '${this.fullId}' is missing its Code Interpreter id (config key ${key}). Deploy the app so the CDK layer registers it.`,
			);
		}
		return { client: this.#client, interpreterId };
	}

	async open(options?: OpenSessionOptions): Promise<CodeSandboxSession> {
		const minutes = resolveSessionTimeoutMinutes(options?.timeoutMinutes, this.#sessionTimeoutMinutes);
		const ctx = await this.#context();
		const response = await ctx.client.send(
			new StartCodeInterpreterSessionCommand({
				codeInterpreterIdentifier: ctx.interpreterId,
				sessionTimeoutSeconds: minutes * 60,
			}),
		);
		if (!response.sessionId)
			throw blocksError(CodeSandboxErrors.OperationFailed, 'Code Interpreter returned no session id.');
		const createdAt = response.createdAt?.getTime() ?? Date.now();
		return new AwsSession(ctx, response.sessionId, new Date(createdAt + minutes * 60_000).toISOString());
	}

	async attach(sessionId: string): Promise<CodeSandboxSession | null> {
		validateSessionId(sessionId);
		const ctx = await this.#context();
		try {
			const session = await ctx.client.send(
				new GetCodeInterpreterSessionCommand({ codeInterpreterIdentifier: ctx.interpreterId, sessionId }),
			);
			if (session.status !== 'READY') return null;
			const createdAt = session.createdAt?.getTime() ?? Date.now();
			const expiresAt = createdAt + (session.sessionTimeoutSeconds ?? 0) * 1000;
			if (expiresAt <= Date.now()) return null;
			return new AwsSession(ctx, sessionId, new Date(expiresAt).toISOString());
		} catch (err) {
			if ((err as { name?: string }).name === 'ResourceNotFoundException') return null;
			throw err;
		}
	}

	async withSession<T>(fn: (session: CodeSandboxSession) => Promise<T>, options?: OpenSessionOptions): Promise<T> {
		const session = await this.open(options);
		try {
			return await fn(session);
		} finally {
			await session.close();
		}
	}

	/** On AWS every session runs in an AgentCore Code Interpreter, so commands are always isolated. */
	async isolation(): Promise<SandboxIsolation> {
		return { isolated: true };
	}

	asAgentTools<TContext = Record<string, any>>(
		options: CodeSandboxAgentToolsOptions<TContext>,
	): CodeSandboxAgentTools<TContext> {
		return createAgentTools((sessionId) => this.attach(sessionId), options);
	}
}
