// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * @internal The `asAgentTools()` definitions shared by the mock, AWS and CDK entries.
 * `attach` is the owning CodeSandbox's own `attach()` (under CDK it throws `synthGuard`'s
 * error, so the tools can be declared at synth but only run at runtime).
 */

import { blocksError } from '@aws-cdk-blocks/core';
import { z } from 'zod';
import { CodeSandboxErrors } from './errors.js';
import type { CodeSandboxAgentTools, CodeSandboxAgentToolsOptions, CodeSandboxSession } from './types.js';
import { validateAgentToolsOptions, validatePath } from './validation.js';

/** Count the non-overlapping occurrences of `needle` in `text`. */
function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

export function createAgentTools<TContext>(
	attach: (sessionId: string) => Promise<CodeSandboxSession | null>,
	options: CodeSandboxAgentToolsOptions<TContext>,
): CodeSandboxAgentTools<TContext> {
	const { maxOutputChars, maxCommandSeconds } = validateAgentToolsOptions(
		options as CodeSandboxAgentToolsOptions<unknown> | undefined,
	);
	const { session: sessionFor, workingDirectory } = options;

	/** The session for this call, from the per-call context only (never the model's input). */
	async function resolve(context: TContext): Promise<CodeSandboxSession> {
		const value = await sessionFor(context);
		if (typeof value === 'string') {
			const session = await attach(value);
			if (!session) {
				throw blocksError(
					CodeSandboxErrors.SessionNotFound,
					`Session '${value}' doesn't exist, was closed, or has expired.`,
				);
			}
			return session;
		}
		if (!value || typeof value.exec !== 'function') {
			throw blocksError(
				CodeSandboxErrors.ValidationFailed,
				'asAgentTools() session callback must return a session id or a session.',
			);
		}
		return value;
	}

	/** A path the model passed, checked and placed under `workingDirectory`. */
	function at(path: string, name = 'path'): string {
		validatePath(path, name);
		return workingDirectory ? `${workingDirectory}/${path}` : path;
	}

	const where = workingDirectory ? `the '${workingDirectory}' directory` : 'the home directory';

	return {
		runCommand: {
			description:
				`Run a shell command (/bin/sh) in the sandbox and return its exit code and output (stdout and stderr together). ` +
				`Commands start in ${where}; each call is a new shell, so a 'cd' does not carry over to the next call. ` +
				'Stdin is empty and nobody can answer a prompt, so use non-interactive flags (for example `npm ci`, `npx --no`). ' +
				'A failing command is a normal result: read the output and fix the cause.',
			parameters: z.object({
				command: z.string().trim().min(1).describe('The command line, for example `npm test`.'),
				cwd: z
					.string()
					.optional()
					.describe(`Directory to run in, relative to ${where}. No '..' and no leading '/'.`),
				timeoutSeconds: z
					.number()
					.int()
					.min(1)
					.max(maxCommandSeconds)
					.optional()
					.describe(`Stop the command after this many seconds (at most ${maxCommandSeconds}).`),
			}),
			untrustedOutput: true,
			handler: async ({ input, context }) => {
				const cwd = input.cwd ? at(input.cwd, 'cwd') : workingDirectory;
				const session = await resolve(context);
				const result = await session.exec(input.command, {
					...(cwd && { cwd }),
					timeoutSeconds: input.timeoutSeconds ?? maxCommandSeconds,
				});
				// Keep the end: that is where a build or test run reports what failed.
				const cut = result.output.length > maxOutputChars;
				return {
					exitCode: result.exitCode,
					output: cut ? result.output.slice(-maxOutputChars) : result.output,
					truncated: cut || result.outputTruncated,
					timedOut: result.timedOut,
				};
			},
		},
		readFile: {
			description: `Read a text file in the sandbox. The path is relative to ${where}. Returns null content when the file doesn't exist.`,
			parameters: z.object({ path: z.string().min(1).describe(`File path relative to ${where}.`) }),
			untrustedOutput: true,
			handler: async ({ input, context }) => {
				const path = at(input.path);
				const content = await (await resolve(context)).readFile(path);
				if (content === null) return { content: null, truncated: false };
				const cut = content.length > maxOutputChars;
				return { content: cut ? content.slice(0, maxOutputChars) : content, truncated: cut };
			},
		},
		writeFile: {
			description: `Create or overwrite a text file in the sandbox, creating parent directories. The path is relative to ${where}.`,
			parameters: z.object({
				path: z.string().min(1).describe(`File path relative to ${where}.`),
				content: z.string().describe('The complete new file content.'),
			}),
			untrustedOutput: true,
			handler: async ({ input, context }) => {
				const path = at(input.path);
				await (await resolve(context)).writeFiles([{ path, content: input.content }]);
				return { path: input.path, length: input.content.length };
			},
		},
		editFile: {
			description:
				`Edit a text file in the sandbox by replacing one exact occurrence of oldText with newText. The path is relative to ${where}. ` +
				'oldText must match the file exactly once, whitespace included; add surrounding lines when it is not unique.',
			parameters: z.object({
				path: z.string().min(1).describe(`File path relative to ${where}.`),
				oldText: z.string().min(1).describe('The exact text to replace. Must occur exactly once in the file.'),
				newText: z.string().describe('The replacement text. Empty to delete oldText.'),
			}),
			untrustedOutput: true,
			handler: async ({ input, context }) => {
				const path = at(input.path);
				const session = await resolve(context);
				const content = await session.readFile(path);
				if (content === null) {
					throw blocksError(CodeSandboxErrors.ValidationFailed, `File '${input.path}' doesn't exist.`);
				}
				const count = occurrences(content, input.oldText);
				if (count !== 1) {
					throw blocksError(
						CodeSandboxErrors.ValidationFailed,
						count === 0
							? `oldText was not found in '${input.path}'.`
							: `oldText occurs ${count} times in '${input.path}'; include more surrounding text so it occurs once.`,
					);
				}
				// A function replacement, so `$&` and other patterns in newText stay literal.
				const updated = content.replace(input.oldText, () => input.newText);
				await session.writeFiles([{ path, content: updated }]);
				return { path: input.path, length: updated.length };
			},
		},
	};
}
