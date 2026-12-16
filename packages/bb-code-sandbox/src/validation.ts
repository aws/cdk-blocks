// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Caller-input checks and helpers shared by `index.mock.ts` and `index.aws.ts`,
 * so both runtimes accept and reject exactly the same input with the same
 * branded error. No AWS SDK or Node-only imports beyond what both entries use.
 *
 * @internal
 */

import { blocksError } from '@aws-cdk-blocks/core';
import { CodeSandboxErrors } from './errors.js';
import type {
	CodeSandboxAgentToolsOptions,
	CodeSandboxOptions,
	ExecOptions,
	ExecResult,
	SandboxFile,
} from './types.js';

/** Session lifetime when neither `open()` nor the constructor sets one. */
export const DEFAULT_SESSION_TIMEOUT_MINUTES = 15;
/** The longest a Code Interpreter session can live: 8 hours. */
export const MAX_SESSION_TIMEOUT_MINUTES = 480;
/** `exec()` timeout when `timeoutSeconds` is unset. */
export const DEFAULT_EXEC_TIMEOUT_SECONDS = 600;
/** The most output `exec()` keeps: the last 1 MiB. */
export const MAX_OUTPUT_CHARS = 1024 * 1024;
const MAX_PATH_LENGTH = 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function invalid(message: string): Error {
	return blocksError(CodeSandboxErrors.ValidationFailed, message);
}

function checkWholeNumber(value: unknown, name: string, min: number, max: number): void {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw invalid(`${name} must be a whole number from ${min} to ${max}.`);
	}
}

/** Validate constructor options. Called in the constructor of every runtime. */
export function validateSandboxOptions(options: CodeSandboxOptions | undefined): void {
	if (options?.network !== undefined && options.network !== 'none' && options.network !== 'public') {
		throw invalid(`network must be 'none' or 'public'.`);
	}
	if (options?.sessionTimeoutMinutes !== undefined) {
		checkWholeNumber(options.sessionTimeoutMinutes, 'sessionTimeoutMinutes', 1, MAX_SESSION_TIMEOUT_MINUTES);
	}
}

/** The session lifetime in minutes for `open()`, after validating `timeoutMinutes`. */
export function resolveSessionTimeoutMinutes(
	timeoutMinutes: number | undefined,
	sandboxDefault: number | undefined,
): number {
	if (timeoutMinutes !== undefined)
		checkWholeNumber(timeoutMinutes, 'timeoutMinutes', 1, MAX_SESSION_TIMEOUT_MINUTES);
	return timeoutMinutes ?? sandboxDefault ?? DEFAULT_SESSION_TIMEOUT_MINUTES;
}

/** Validate a session id passed to `attach()`. */
export function validateSessionId(sessionId: unknown): asserts sessionId is string {
	if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) {
		throw invalid('sessionId must be a non-empty string of letters, digits, "_" or "-".');
	}
}

/**
 * Validate a path inside the session: relative, no `..` segments, no NUL.
 * Code Interpreter rejects anything outside the home directory as "path
 * traversal", so the mock enforces the same rule.
 */
export function validatePath(path: unknown, name = 'path'): asserts path is string {
	if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) {
		throw invalid(`${name} must be a non-empty string of at most ${MAX_PATH_LENGTH} characters.`);
	}
	if (path.includes('\0')) throw invalid(`${name} must not contain a NUL character.`);
	if (path.startsWith('/') || path.startsWith('\\')) {
		throw invalid(`${name} must be relative to the session's home directory, not absolute.`);
	}
	if (path.split(/[/\\]/).includes('..')) throw invalid(`${name} must not contain '..' segments.`);
}

/** Validate the command and options of `exec()`. Returns the timeout in seconds. */
export function validateExec(command: unknown, options: ExecOptions | undefined): number {
	if (typeof command !== 'string' || command.trim().length === 0) {
		throw invalid('command must be a non-empty string.');
	}
	if (command.includes('\0')) throw invalid('command must not contain a NUL character.');
	if (options?.cwd !== undefined) validatePath(options.cwd, 'cwd');
	if (options?.env !== undefined) {
		if (typeof options.env !== 'object' || options.env === null) throw invalid('env must be an object of strings.');
		for (const [key, value] of Object.entries(options.env)) {
			if (!ENV_NAME.test(key)) throw invalid(`env name '${key}' must match [A-Za-z_][A-Za-z0-9_]*.`);
			if (typeof value !== 'string' || value.includes('\0')) {
				throw invalid(`env value for '${key}' must be a string without NUL characters.`);
			}
		}
	}
	if (options?.timeoutSeconds !== undefined) {
		checkWholeNumber(options.timeoutSeconds, 'timeoutSeconds', 1, MAX_SESSION_TIMEOUT_MINUTES * 60);
	}
	return options?.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_SECONDS;
}

/** Default and bounds of `asAgentTools()`'s `maxOutputChars`. */
export const DEFAULT_AGENT_OUTPUT_CHARS = 20_000;

/**
 * Validate the options of `asAgentTools()`, so a bad value fails when the tools are
 * defined rather than on every tool call. Returns the resolved limits.
 */
export function validateAgentToolsOptions(options: CodeSandboxAgentToolsOptions<unknown> | undefined): {
	maxOutputChars: number;
	maxCommandSeconds: number;
} {
	if (typeof options?.session !== 'function') {
		throw invalid(
			'asAgentTools() needs a `session` callback that returns the session id (or session) for the tool context.',
		);
	}
	if (options.workingDirectory !== undefined) validatePath(options.workingDirectory, 'workingDirectory');
	const maxOutputChars = options.maxOutputChars ?? DEFAULT_AGENT_OUTPUT_CHARS;
	checkWholeNumber(maxOutputChars, 'maxOutputChars', 1000, MAX_OUTPUT_CHARS);
	const maxCommandSeconds = options.maxCommandSeconds ?? DEFAULT_EXEC_TIMEOUT_SECONDS;
	checkWholeNumber(maxCommandSeconds, 'maxCommandSeconds', 1, MAX_SESSION_TIMEOUT_MINUTES * 60);
	return { maxOutputChars, maxCommandSeconds };
}

/** Validate the argument of `writeFiles()`. */
export function validateFiles(files: unknown): asserts files is SandboxFile[] {
	if (!Array.isArray(files) || files.length === 0) throw invalid('files must be a non-empty array.');
	for (const file of files as SandboxFile[]) {
		validatePath(file?.path, 'file path');
		if (typeof file.content !== 'string' && !(file.content instanceof Uint8Array)) {
			throw invalid(`content of '${file.path}' must be a string or a Uint8Array.`);
		}
	}
}

/** Quote a value for `/bin/sh` as a single-quoted word. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The exact shell line both runtimes run for `exec()`: a subshell that changes
 * to `cwd`, exports `env`, then runs the command, so neither leaks into later
 * commands of the same session.
 */
export function buildShellCommand(command: string, options: ExecOptions | undefined): string {
	const parts: string[] = [];
	if (options?.cwd !== undefined) parts.push(`cd ${shellQuote(options.cwd)}`);
	for (const [key, value] of Object.entries(options?.env ?? {})) parts.push(`export ${key}=${shellQuote(value)}`);
	parts.push(command);
	// A newline before the closing parenthesis, so a trailing comment in the
	// command can't swallow it. `2>&1` gives one combined stream in both
	// runtimes (Code Interpreter's terminal merges them anyway). Nothing can type
	// into a command, so stdin is empty: a command that asks a question (npx
	// offering to install a package) reads end of input and fails at once
	// instead of waiting until the timeout.
	return `(\n${parts.join('\n')}\n) < /dev/null 2>&1`;
}

/** Normalize line endings and keep at most the last {@link MAX_OUTPUT_CHARS} characters. */
export function finishOutput(
	raw: string,
	fields: Pick<ExecResult, 'exitCode' | 'timedOut' | 'durationMs'>,
): ExecResult {
	const normalized = raw.replace(/\r\n/g, '\n');
	const outputTruncated = normalized.length > MAX_OUTPUT_CHARS;
	return {
		...fields,
		output: outputTruncated ? normalized.slice(-MAX_OUTPUT_CHARS) : normalized,
		outputTruncated,
	};
}

/**
 * The config key under which the CDK layer registers the Code Interpreter id
 * and the AWS runtime reads it. Derived from the scoped `fullId`, so two
 * sandboxes with the same `id` in different scopes get distinct keys.
 */
export function codeInterpreterIdConfigKey(fullId: string): string {
	return `BLOCKS_CODE_SANDBOX_ID_${fullId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}
