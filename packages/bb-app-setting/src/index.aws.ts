// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import { Logger } from '@aws-cdk-blocks/bb-logger';
import type { ScopeParent } from '@aws-cdk-blocks/core';
import { installClientUserAgent, Scope } from '@aws-cdk-blocks/core';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { AppSettingRuntime } from './runtime.js';
import type { AppSettingOptions, InternalAppSettingOptions } from './types.js';
import { BB_NAME, BB_VERSION } from './version.js';

// Re-export public types from types module (canonical source)
export { AppSettingErrors } from './errors.js';
export type { AppSettingOptions } from './types.js';
export { SECRETS_BULK_CONSTRUCT_ID } from './secrets-bulk.js';

// ── AppSetting (AWS runtime) ────────────────────────────────────────────────

/**
 * A single application configuration value backed by SSM Parameter Store.
 *
 * **When to use:** You need to store and retrieve a non-secret configuration
 * value at runtime — a feature flag, API URL, threshold, or structured config
 * object. `secret: true` encrypts the stored value, a free fallback for a
 * low-value secret; for a production secret (API keys, tokens, passwords) use
 * `Secret`, the recommended home for credentials.
 *
 * **When NOT to use:** If you need structured key-value data with conditional
 * writes and queries, use `KVStore`.
 *
 * **Best practices:**
 * - One AppSetting per logical configuration value
 * - Use a schema for structured objects to get type safety and runtime validation
 * - `secret: true` encrypts a low-value secret for free; reach for `Secret` for production credentials
 *
 * **Scaling:** Standard-tier SSM parameters. 40 TPS default for GetParameter
 * (can be increased). No cost for standard parameters.
 */
export class AppSetting<T = string> extends Scope {
	/**
	 * Reference an SSM parameter created and owned **outside this stack** (e.g. a
	 * connection string stored by `npm run db -- connect --stage`). At runtime this
	 * reads the value like any other setting; the construct-time behavior (no
	 * create/seed/tag/delete, read-only grant) is applied by the CDK variant. The
	 * factory exists on every variant so app code uses one API across dev/deploy.
	 */
	static fromExisting<T = string>(
		scope: ScopeParent,
		id: string,
		options: { name: string; secret?: boolean; kmsKeyArn?: string },
	): AppSetting<T> {
		const opts: InternalAppSettingOptions<T> = { ...options, external: true };
		return new AppSetting<T>(scope, id, opts);
	}

	readonly bbName = BB_NAME;
	private readonly runtime: AppSettingRuntime<T>;

	/** @internal Logger for internal operations. Defaults to error-level when not provided. */
	protected log: ChildLogger;

	constructor(scope: ScopeParent, id: string, options: AppSettingOptions<T>) {
		super(id, { parent: scope, bbName: BB_NAME, bbVersion: BB_VERSION });
		this.log = options?.logger ?? new Logger(this, 'logger', { level: 'error' });

		const client = new SSMClient({
			customUserAgent: this.buildUserAgentChain(),
		});
		installClientUserAgent(client);
		this.runtime = new AppSettingRuntime(this, options, {
			client,
			commands: () => ({ GetParameterCommand, PutParameterCommand }),
		});
	}

	/**
	 * Retrieve the current value.
	 *
	 * Returns the stored SSM parameter value. The parameter is guaranteed
	 * to exist because the CDK layer creates it with the initial value.
	 *
	 * @returns The current value.
	 * @throws {AppSettingErrors.ParameterNotFound} If the parameter does not exist in SSM (e.g., deleted out-of-band),
	 *   or a `secret: true` setting has an empty value.
	 *
	 * @example
	 * ```typescript
	 * const retries = await maxRetries.get();
	 * ```
	 */
	async get(): Promise<T> {
		return this.runtime.get();
	}

	/**
	 * Update the value at runtime.
	 *
	 * Overwrites the current SSM parameter value. When a schema is configured,
	 * the value is validated before writing.
	 *
	 * @param value - The new value to store.
	 * @throws {AppSettingErrors.ValidationFailed} If schema validation fails, the value has no JSON representation (e.g. `undefined`, a function, a bigint), or the value exceeds 4 KB (4,096 characters of JSON).
	 *   Also if the value contains a double-brace expression (`{{...}}`), which SSM reserves for parameter references,
	 *   or a `secret: true` value is longer than the account's default parameter tier allows (4,096 bytes of UTF-8 in the standard tier).
	 *   Also if a `secret: true` setting is given an empty string, which `get()` would refuse.
	 *
	 * @example
	 * ```typescript
	 * await maxRetries.put('5');
	 * await config.put({ maxRetries: 5, timeout: 10000 });
	 * ```
	 */
	async put(value: T): Promise<void> {
		await this.runtime.put(value);
	}
}
