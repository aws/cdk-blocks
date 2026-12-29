// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed error constants for CodeSandbox. Match them in catch blocks with
 * `isBlocksError(e, CodeSandboxErrors.Foo)` from `@aws-cdk-blocks/core` — errors
 * cross the wire by `name`, so the same guard works server- and client-side.
 *
 * A command that exits non-zero is not an error: `exec()` resolves with its
 * `exitCode`.
 *
 * @example
 * ```typescript
 * import { isBlocksError } from '@aws-cdk-blocks/core';
 *
 * try {
 *   await session.exec('npm test');
 * } catch (e: unknown) {
 *   if (isBlocksError(e, CodeSandboxErrors.SessionNotFound)) {
 *     // the session timed out or was closed: open a new one
 *   }
 *   throw e;
 * }
 * ```
 */
export const CodeSandboxErrors = {
	/** An argument is invalid: an empty command, a path with `..`, a timeout out of range, a bad env name. */
	ValidationFailed: 'ValidationFailedException',
	/** The session doesn't exist, was closed, or has passed its timeout. */
	SessionNotFound: 'SessionNotFoundException',
	/** The sandbox rejected an operation for another reason, for example a write it couldn't complete. */
	OperationFailed: 'SandboxOperationFailedException',
	/** CodeSandbox was used in an unsupported environment (the browser). */
	NotSupported: 'NotSupportedException',
} as const;
