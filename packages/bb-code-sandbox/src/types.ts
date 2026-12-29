// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared types for CodeSandbox. Imported by the mock, aws, cdk, and browser
 * entry points. Types only — this file has zero runtime dependencies.
 */

import type { z } from 'zod';

/**
 * Network access for code running in a sandbox session.
 *
 * - `'none'` (default): no network at all. Code can't download packages,
 *   clone repositories or call other services.
 * - `'public'`: outbound internet access, for example to `npm install` or
 *   `pip install`. Anything the code fetches runs inside the sandbox, so only
 *   pick this when the workload needs it.
 */
export type CodeSandboxNetwork = 'none' | 'public';

/** Options for constructing a {@link CodeSandbox}. */
export interface CodeSandboxOptions {
	/**
	 * Network access for every session of this sandbox. Changing it replaces the
	 * underlying sandbox resource on the next deploy.
	 *
	 * @default 'none'
	 */
	network?: CodeSandboxNetwork;

	/**
	 * How long a session lives, in minutes, when `open()` doesn't set
	 * `timeoutMinutes`. A session ends at this time even if commands are still
	 * running, and everything in it is lost. Whole minutes from 1 to 480 (8 hours).
	 *
	 * @default 15
	 */
	sessionTimeoutMinutes?: number;
}

/**
 * Whether a sandbox runs its sessions' commands isolated from the machine it runs on, from
 * {@link CodeSandbox.isolation}. On AWS this is always `isolated: true`.
 */
export type SandboxIsolation = { isolated: true } | { isolated: false; reason: string };

/** Options for {@link CodeSandbox.open}. */
export interface OpenSessionOptions {
	/**
	 * How long this session lives, in minutes. Whole minutes from 1 to 480.
	 *
	 * @default the sandbox's `sessionTimeoutMinutes` (15 when unset)
	 */
	timeoutMinutes?: number;
}

/** Options for {@link CodeSandboxSession.exec}. */
export interface ExecOptions {
	/**
	 * Working directory for the command, relative to the session's home
	 * directory (the directory every command starts in). No `..` segments and
	 * no leading `/`.
	 *
	 * @default the session's home directory
	 */
	cwd?: string;

	/**
	 * Extra environment variables for this command only. Names must match
	 * `[A-Za-z_][A-Za-z0-9_]*`. Values are passed to the command, so never put
	 * credentials here: everything in a session is readable by the code it runs.
	 */
	env?: Record<string, string>;

	/**
	 * Stop the command after this many seconds. The result then has
	 * `timedOut: true` and `exitCode: null`. Whole seconds from 1 to 28,800.
	 *
	 * @default 600
	 */
	timeoutSeconds?: number;
}

/** The result of {@link CodeSandboxSession.exec}. A non-zero exit code is a result, not an error. */
export interface ExecResult {
	/** The command's exit code, or `null` when it was stopped by `timeoutSeconds`. */
	exitCode: number | null;
	/**
	 * Standard output and standard error together, in the order the command
	 * wrote them, with `\n` line endings. At most the last 1 MiB is kept; see
	 * `outputTruncated`.
	 */
	output: string;
	/** `true` when the output was longer than 1 MiB and only its end is in `output`. */
	outputTruncated: boolean;
	/** `true` when the command was stopped because it ran past `timeoutSeconds`. */
	timedOut: boolean;
	/** Wall-clock time the command took, in milliseconds. */
	durationMs: number;
}

/** A file for {@link CodeSandboxSession.writeFiles}. */
export interface SandboxFile {
	/**
	 * Path relative to the session's home directory, for example `src/app.ts`.
	 * Parent directories are created. No `..` segments and no leading `/`.
	 */
	path: string;
	/** File content. A string is written as UTF-8. */
	content: string | Uint8Array;
}

/**
 * An open sandbox session: an isolated machine with its own file system that
 * lives until {@link CodeSandboxSession.close} or its timeout. Get one from
 * {@link CodeSandbox.open} or {@link CodeSandbox.attach}.
 */
export interface CodeSandboxSession {
	/** The session id. Pass it to `attach()` to use the session from another process. */
	readonly id: string;
	/** When the session ends at the latest, as an ISO 8601 timestamp. */
	readonly expiresAt: string;

	/**
	 * Run a shell command (`/bin/sh -c`) in the session.
	 *
	 * @param command - The command line, for example `npm ci && npm test`.
	 * @param options - Working directory, extra environment variables and timeout.
	 * @returns The exit code and combined output. A failing command resolves; it does not throw.
	 * @throws {CodeSandboxErrors.ValidationFailed} If `command` is empty or an option is invalid.
	 * @throws {CodeSandboxErrors.SessionNotFound} If the session was closed or has expired.
	 */
	exec(command: string, options?: ExecOptions): Promise<ExecResult>;

	/**
	 * Write files into the session, creating parent directories. Existing files
	 * are overwritten.
	 *
	 * @throws {CodeSandboxErrors.ValidationFailed} If a path is invalid or `files` is empty.
	 * @throws {CodeSandboxErrors.SessionNotFound} If the session was closed or has expired.
	 */
	writeFiles(files: SandboxFile[]): Promise<void>;

	/**
	 * Read a file from the session as UTF-8 text.
	 *
	 * @param path - Path relative to the session's home directory.
	 * @returns The file content, or `null` when the file doesn't exist.
	 * @throws {CodeSandboxErrors.ValidationFailed} If `path` is invalid.
	 * @throws {CodeSandboxErrors.SessionNotFound} If the session was closed or has expired.
	 */
	readFile(path: string): Promise<string | null>;

	/**
	 * End the session and discard its files. Closing a session that already
	 * ended does nothing.
	 */
	close(): Promise<void>;
}

// ── Agent tools ────────────────────────────────────────────────────────────

/** Options for {@link CodeSandbox.asAgentTools}. */
export interface CodeSandboxAgentToolsOptions<TContext> {
	/**
	 * Which session the tools act on, derived from the agent's per-call tool context
	 * (the value passed to `stream()`, `submit()` or `resume()`), never from the model's
	 * input. Return a session id (the tools `attach()` to it) or an open session.
	 *
	 * Called on every tool call, and calls of a parallel batch can run at the same time,
	 * so a callback that opens a session on first use must open it once per task.
	 */
	session: (context: TContext) => string | CodeSandboxSession | Promise<string | CodeSandboxSession>;

	/**
	 * Directory the tools work in, relative to the session's home directory, for
	 * example `repo` after the app unpacked a repository there. Command working
	 * directories and file paths the model passes are relative to it.
	 *
	 * @default the session's home directory
	 */
	workingDirectory?: string;

	/**
	 * Most characters of command output or file content returned to the model. Output
	 * keeps its end (where errors are), a file keeps its start; the result says when it
	 * was cut. Whole number from 1,000 to 1,000,000.
	 *
	 * @default 20000
	 */
	maxOutputChars?: number;

	/**
	 * Longest a command the model runs may take, in seconds. The model can ask for less.
	 * Whole seconds from 1 to 28,800.
	 *
	 * @default 600
	 */
	maxCommandSeconds?: number;
}

/** Result of the `runCommand` agent tool. */
export type RunCommandToolResult = {
	/** Exit code, or `null` when the command ran past its timeout and was stopped. */
	exitCode: number | null;
	/** Standard output and standard error together; only the end when `truncated`. */
	output: string;
	/** `true` when `output` is only the end of what the command wrote. */
	truncated: boolean;
	/** `true` when the command was stopped at its timeout. */
	timedOut: boolean;
};

/** Result of the `readFile` agent tool. */
export type ReadFileToolResult = {
	/** The file's start, or `null` when the file doesn't exist. */
	content: string | null;
	/** `true` when `content` is only the start of the file. */
	truncated: boolean;
};

/** Result of the `writeFile` and `editFile` agent tools. */
export type WriteFileToolResult = {
	/** The path written, as the model passed it. */
	path: string;
	/** Characters in the file after the write. */
	length: number;
};

/**
 * One tool definition returned by {@link CodeSandbox.asAgentTools}. It is a plain object
 * shaped like `@aws-cdk-blocks/bb-agent`'s `ToolDefinition`, so this package doesn't depend on
 * the agent package: pass it to the `tool()` factory in an Agent's `tools` callback.
 */
export type CodeSandboxAgentTool<TContext, TInput, TResult> = {
	/** Tool description shown to the model. */
	description: string;
	/** The tool's input schema. */
	parameters: z.ZodType<TInput>;
	/**
	 * Always `true`: command output and file contents come from the code in the sandbox,
	 * which the app doesn't control (a cloned repository, files the model wrote).
	 */
	untrustedOutput: true;
	/** Runs the tool in the session from `options.session`. */
	handler: (args: { input: TInput; context: TContext }) => Promise<TResult>;
};

/**
 * The tools returned by {@link CodeSandbox.asAgentTools}: run a command, and read, write
 * and edit files, all in one sandbox session.
 */
export type CodeSandboxAgentTools<TContext> = {
	/** Run a shell command. A failing command is a result, not an error. */
	runCommand: CodeSandboxAgentTool<
		TContext,
		{ command: string; cwd?: string; timeoutSeconds?: number },
		RunCommandToolResult
	>;
	/** Read a text file. */
	readFile: CodeSandboxAgentTool<TContext, { path: string }, ReadFileToolResult>;
	/** Create or overwrite a text file. */
	writeFile: CodeSandboxAgentTool<TContext, { path: string; content: string }, WriteFileToolResult>;
	/** Replace one exact occurrence of a text in a file. */
	editFile: CodeSandboxAgentTool<TContext, { path: string; oldText: string; newText: string }, WriteFileToolResult>;
};
