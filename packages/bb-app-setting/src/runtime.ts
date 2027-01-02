// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The runtime behaviour of `AppSetting`, used by both `index.aws.ts` and `index.mock.ts`.
 *
 * The entries differ only in the SSM client they pass in: the real one, or the in-process fake of
 * `fake-ssm.ts`. So the requests, the decoding of responses and the mapping of SSM errors that an app
 * gets on AWS also run in local development.
 */

import { blocksError, brandBlocksError, getSdkIdentifiers, registerSdkIdentifiers } from '@aws-cdk-blocks/core';
import type {
	GetParameterCommand,
	GetParameterCommandOutput,
	PutParameterCommand,
	PutParameterCommandOutput,
} from '@aws-sdk/client-ssm';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { AppSettingErrors } from './errors.js';
import type { AppSettingOptions } from './types.js';
import {
	assertNoParameterReference,
	assertSecretValueNotEmpty,
	assertValueWithinSizeLimit,
	MAX_SECRET_BYTES,
	serializeValue,
} from './validation.js';

/** The SSM client operations `AppSetting` uses. `SSMClient` satisfies it. */
export interface SsmClient {
	send(command: GetParameterCommand): Promise<GetParameterCommandOutput>;
	send(command: PutParameterCommand): Promise<PutParameterCommandOutput>;
}

/** What an entry passes in. */
export interface Ssm {
	client: SsmClient;
	/**
	 * The command classes. The AWS entry imports them statically, so that a bundler keeps only those
	 * two. The local entry loads the SDK on the first call, because it adds about 60 ms to the 95 ms
	 * that importing the block takes.
	 */
	commands(): SsmCommands | Promise<SsmCommands>;
}

type SsmCommands = Pick<typeof import('@aws-sdk/client-ssm'), 'GetParameterCommand' | 'PutParameterCommand'>;

/** The parameter a setting reads and writes: the explicit name, else one derived from the scope tree. */
export function parameterNameFor(fullId: string, name: string | undefined): string {
	return name ?? `/${fullId}`;
}

// Uses core's prefixing `blocksError` (message prefixed with the error `name`).
// The `blocksError` in validation.ts is deliberately UNPREFIXED to preserve the
// CDK synth error text — keep that one local; do not route it through core.
// @see validation.ts

async function validateSchema<T>(schema: StandardSchemaV1<T> | undefined, value: unknown): Promise<void> {
	if (!schema) return;
	const result = schema['~standard'].validate(value);
	const resolved = result instanceof Promise ? await result : result;
	if (resolved.issues) {
		throw blocksError(AppSettingErrors.ValidationFailed, resolved.issues[0].message);
	}
}

/** The reads and writes of one setting. */
export class AppSettingRuntime<T> {
	readonly #setting: { readonly fullId: string };
	readonly #schema?: StandardSchemaV1<T>;
	readonly #isSecret: boolean;
	readonly #kmsKeyArn?: string;
	readonly #ssm: Ssm;

	constructor(setting: { readonly fullId: string }, options: AppSettingOptions<T>, ssm: Ssm) {
		this.#setting = setting;
		this.#schema = options.schema;
		this.#isSecret = options.secret ?? false;
		this.#kmsKeyArn = options.kmsKeyArn;
		this.#ssm = ssm;
		registerSdkIdentifiers(setting.fullId, { parameterName: parameterNameFor(setting.fullId, options.name) });
	}

	async get(): Promise<T> {
		// Resolved on each call, not in the constructor, so a name registered later is used.
		const { parameterName } = getSdkIdentifiers(this.#setting);
		const { GetParameterCommand } = await this.#ssm.commands();
		let result: GetParameterCommandOutput;
		try {
			result = await this.#ssm.client.send(
				new GetParameterCommand({ Name: parameterName, WithDecryption: this.#isSecret }),
			);
		} catch (error) {
			throw toAppSettingError(error, 'get', parameterName);
		}

		const raw = result.Parameter?.Value;
		if (raw === undefined) {
			throw blocksError(AppSettingErrors.ParameterNotFound, `Parameter "${parameterName}" has no value`);
		}

		let value: T;
		try {
			value = JSON.parse(raw) as T;
		} catch {
			// fallback for old-format values
			value = raw as T;
		}

		if (this.#isSecret && value === '') {
			throw blocksError(
				AppSettingErrors.ParameterNotFound,
				`Secret parameter "${parameterName}" has an empty value — secrets must not be empty`,
			);
		}
		return value;
	}

	async put(value: T): Promise<void> {
		await validateSchema(this.#schema, value);
		// get() refuses an empty secret, so reject it here.
		assertSecretValueNotEmpty(value, this.#isSecret);
		const serialized = serializeValue(value);
		assertNoParameterReference(serialized);
		assertValueWithinSizeLimit(serialized, this.#isSecret);

		const { parameterName } = getSdkIdentifiers(this.#setting);
		const { PutParameterCommand } = await this.#ssm.commands();
		try {
			await this.#ssm.client.send(
				new PutParameterCommand({
					Name: parameterName,
					Value: serialized,
					Type: this.#isSecret ? 'SecureString' : 'String',
					Overwrite: true,
					// Re-specify the CMK on overwrite: SSM falls back to the default aws/ssm
					// key when KeyId is omitted, which would silently downgrade encryption.
					...(this.#isSecret && this.#kmsKeyArn ? { KeyId: this.#kmsKeyArn } : {}),
				}),
			);
		} catch (error) {
			const isSecretOverLimit = this.#isSecret && Buffer.byteLength(serialized) > MAX_SECRET_BYTES;
			throw toAppSettingError(error, 'put', parameterName, isSecretOverLimit);
		}
	}
}

/**
 * The error to throw for a failed SSM call: a branded `AppSettingErrors` error where SSM's answer is
 * part of the block's contract, else the SDK error itself, which reaches a client as a nameless 500.
 *
 * A branded message reaches the client, so it never quotes SSM's text or the value. The SDK error is
 * the non-enumerable `cause`, for server-side logs.
 *
 * SSM answers `ValidationException` for other parts of the request too, such as the parameter name, which
 * the user who supplied the value cannot correct. The error name does not tell them apart, so the value
 * decides: a secret over the byte limit is the one known value rule that is left to SSM.
 */
function toAppSettingError(
	error: unknown,
	operation: 'get' | 'put',
	parameterName: string,
	isSecretOverLimit = false,
): unknown {
	const ssmName = error instanceof Error ? error.name : undefined;
	if (operation === 'get' && ssmName === 'ParameterNotFound') {
		return withCause(AppSettingErrors.ParameterNotFound, `Parameter "${parameterName}" does not exist`, error);
	}
	if (operation === 'put' && isSecretOverLimit && ssmName === 'ValidationException') {
		return withCause(
			AppSettingErrors.ValidationFailed,
			`SSM rejected the secret value for parameter "${parameterName}". Its JSON form has more than ` +
				`${MAX_SECRET_BYTES} bytes of UTF-8, the limit of the standard parameter tier`,
			error,
		);
	}
	return error;
}

function withCause(name: string, message: string, cause: unknown): Error {
	const error = new Error(`${name}: ${message}`, { cause });
	error.name = name;
	return brandBlocksError(error);
}
