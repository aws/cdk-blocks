// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { blocksError as prefixedBlocksError, brandBlocksError } from '@aws-cdk-blocks/core';
import { AppSettingErrors } from './errors.js';
import type { InternalAppSettingOptions } from './types.js';

// The runtime error paths (runtime.ts) use core's prefixing
// `blocksError` (message becomes `${name}: ${message}`). This helper stays
// local and deliberately leaves the message UNPREFIXED: these checks moved out
// of the CDK constructor, which threw a plain message, so keeping it unprefixed
// preserves the exact pre-refactor CDK synth error text.
//
// NOTE: do not re-prefix this one or route it through core's `blocksError` —
// adding the `${name}: ` prefix would change the CDK synth text that existing
// behavior pins.
function blocksError(name: string, message: string): Error {
	const err = new Error(message);
	err.name = name;
	return brandBlocksError(err);
}

/**
 * Validate the synchronous option combinations for an AppSetting.
 *
 * These checks depend only on which options are set together (not on the
 * supplied value against a schema, which can be async), so they must behave
 * identically in local mock and CDK. Async Standard Schema value validation
 * stays in each variant's own `put()` path.
 *
 * Throws {@link AppSettingErrors.ValidationFailed} on the first invalid
 * combination. `external` is package-internal (set only by `fromExisting`).
 */
export function validateAppSettingOptions<T>(id: string, options: InternalAppSettingOptions<T>): void {
	const external = options.external ?? false;

	if (options.secret && options.schema) {
		throw blocksError(
			AppSettingErrors.ValidationFailed,
			`AppSetting '${id}': 'secret' and 'schema' cannot be used together. ` +
				`Secrets are always plain strings. Remove the schema or the secret flag.`,
		);
	}

	if (options.schema && options.value === undefined) {
		throw blocksError(
			AppSettingErrors.ValidationFailed,
			`AppSetting '${id}': a schema is provided but no value. ` +
				`Provide a value that conforms to the schema so the SSM parameter is valid on first deploy.`,
		);
	}

	if (options.kmsKeyArn !== undefined) {
		if (!options.secret) {
			throw blocksError(
				AppSettingErrors.ValidationFailed,
				`AppSetting '${id}': 'kmsKeyArn' is only valid with 'secret: true'. ` +
					`Non-secret String parameters are not encrypted.`,
			);
		}
		if (options.kmsKeyArn.trim() === '') {
			throw blocksError(
				AppSettingErrors.ValidationFailed,
				`AppSetting '${id}': 'kmsKeyArn' must be a non-empty KMS key ARN. ` +
					`Omit it to use the default aws/ssm key.`,
			);
		}
	}

	if (options.secret && options.value !== undefined) {
		throw blocksError(
			AppSettingErrors.ValidationFailed,
			`AppSetting '${id}': secrets should not have a value in source code. ` +
				`Remove the value — a random secret will be generated on first deploy. ` +
				`Set the real value at runtime via AppSetting.put().`,
		);
	}

	if (external && options.value !== undefined) {
		throw blocksError(
			AppSettingErrors.ValidationFailed,
			`AppSetting '${id}': 'external' settings are owned elsewhere and must not have a value. ` +
				`Remove the value — the parameter is created and seeded outside this stack.`,
		);
	}

	if (external && !options.name) {
		throw blocksError(
			AppSettingErrors.ValidationFailed,
			`AppSetting '${id}': 'external' requires an explicit 'name' referencing the existing parameter.`,
		);
	}

	if (!options.secret && !external && options.value === undefined) {
		throw blocksError(
			AppSettingErrors.ValidationFailed,
			`AppSetting '${id}': non-secret settings require a value. ` +
				`Provide an initial value for the SSM parameter.`,
		);
	}
}

/**
 * Reject an empty string for a `secret: true` setting.
 *
 * `get()` throws {@link AppSettingErrors.ParameterNotFound} for an empty secret,
 * so `put('')` must not store one: it would succeed and leave every later read
 * failing. Called after schema validation and before the size check.
 */
export function assertSecretValueNotEmpty(value: unknown, isSecret: boolean): void {
	if (isSecret && value === '') {
		throw prefixedBlocksError(AppSettingErrors.ValidationFailed, 'A secret value must not be empty');
	}
}

/**
 * SSM standard-tier parameter value limit.
 *
 * The documentation gives it as 4 KB, but SSM counts characters as JavaScript does (UTF-16 code units):
 * it stores multibyte text of more than 4,096 bytes, and an emoji counts as two.
 */
export const MAX_VALUE_CHARACTERS = 4096;

/** The limit an encrypted (`SecureString`) standard-tier value has as well, in bytes of UTF-8. */
export const MAX_SECRET_BYTES = 4096;

/**
 * Serialize a value for storage, rejecting values with no JSON representation.
 *
 * `put()` stores `JSON.stringify(value)`. For `undefined`, a function or a
 * symbol that returns `undefined` (nothing to store), and for a bigint or a
 * circular object it throws a raw `TypeError`. Both cases become
 * {@link AppSettingErrors.ValidationFailed} here, with a fixed message so no
 * engine-specific text reaches the client. That text can quote the value's
 * key names (a circular `TypeError` names the closing property), so it is
 * kept only as the error's non-enumerable `cause`, for server-side logs.
 *
 * Called after schema validation and before the size check, for secret and
 * non-secret settings alike.
 */
export function serializeValue(value: unknown): string {
	let serialized: string | undefined;
	let cause: unknown;
	try {
		serialized = JSON.stringify(value);
	} catch (e) {
		serialized = undefined;
		cause = e;
	}
	if (serialized === undefined) {
		const name = AppSettingErrors.ValidationFailed;
		// `new Error(message, { cause })` defines `cause` as non-enumerable, so
		// the RPC serializer does not send it to the client.
		const error = new Error(
			`${name}: Value of type ${typeof value} cannot be stored: it has no JSON representation`,
			cause === undefined ? undefined : { cause },
		);
		error.name = name;
		throw brandBlocksError(error);
	}
	return serialized;
}

/**
 * Reject a value with a double-brace expression (`{{...}}`), which SSM reserves for references to other
 * parameters.
 *
 * SSM matches the whole stored text: it refuses a `{{` with a `}}` anywhere after it, also when that `}}`
 * closes two JSON objects, and it stores a `{{` or `}}` alone.
 */
export function assertNoParameterReference(serialized: string): void {
	const open = serialized.indexOf('{{');
	if (open !== -1 && serialized.includes('}}', open + 2)) {
		throw prefixedBlocksError(
			AppSettingErrors.ValidationFailed,
			'Value contains a double-brace expression ("{{...}}"), which SSM reserves for parameter references',
		);
	}
}

/**
 * Reject a non-secret value whose serialized form exceeds the SSM standard-tier limit.
 *
 * Checked before the write, although SSM checks it too: an account whose default parameter tier is
 * not standard would store the value as an advanced parameter, which is charged. Unlike
 * {@link validateAppSettingOptions}, this uses core's prefixing `blocksError`
 * (message `${name}: ${message}`), matching the other runtime `put()` errors.
 *
 * A secret value is left to SSM (unchanged behavior), so its limit is that of the account's default tier.
 */
export function assertValueWithinSizeLimit(serialized: string, isSecret: boolean): void {
	if (isSecret) return;
	if (serialized.length > MAX_VALUE_CHARACTERS) {
		throw prefixedBlocksError(
			AppSettingErrors.ValidationFailed,
			`Value size ${serialized.length} characters exceeds the 4 KB (${MAX_VALUE_CHARACTERS} characters) limit`,
		);
	}
}
