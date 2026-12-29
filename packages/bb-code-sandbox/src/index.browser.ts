// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Browser stub — CodeSandbox runs server-side only. Starting sandbox sessions
// from the browser would need the app's AWS permissions in the client, so
// instantiation throws.
import { CodeSandboxErrors } from './errors.js';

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

function blocksError(name: string, message: string): Error {
	const err = new Error(`${name}: ${message}`);
	err.name = name;
	return err;
}

export class CodeSandbox {
	constructor(..._args: unknown[]) {
		throw blocksError(
			CodeSandboxErrors.NotSupported,
			'CodeSandbox cannot be instantiated in browser/client code — it runs server-side only.',
		);
	}

	asAgentTools(..._args: unknown[]): never {
		throw blocksError(CodeSandboxErrors.NotSupported, 'CodeSandbox agent tools run server-side only.');
	}
}
