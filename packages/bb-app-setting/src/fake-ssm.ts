// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * An in-process stand-in for SSM Parameter Store, for local development and tests.
 *
 * It answers the two commands `AppSetting` sends as SSM does, with SSM's error names, and keeps the
 * values in `.cdk-blocks/local/data/settings.json`. That file is keyed by the setting's `fullId`, not
 * by parameter name.
 *
 * It holds the size limits that decide whether a value is stored. DESIGN.md lists what it leaves out.
 */

import type { Scope } from '@aws-cdk-blocks/core';
import {
	getMockDataDir,
	readLocalEntryJson,
	seedLocalEntries,
	updateLocalEntries,
} from '@aws-cdk-blocks/core/bb-utils';
import type {
	GetParameterCommand,
	GetParameterCommandOutput,
	PutParameterCommand,
	PutParameterCommandOutput,
} from '@aws-sdk/client-ssm';
import type { SsmClient } from './runtime.js';
import { MAX_SECRET_BYTES, MAX_VALUE_CHARACTERS } from './validation.js';

/**
 * The SSM client of one local setting. It has one parameter, held in the entry under the setting's own
 * `fullId`, which is the key the settings file and the dashboard use. It answers for any parameter name,
 * because the name registered for a setting can change after the setting is constructed.
 */
export class FakeSsm implements SsmClient {
	readonly #setting: Scope;
	readonly #initialValue: unknown;
	#nextFailure: Error | undefined;

	/** Creates the parameter, as a deploy does: the initial value is stored unless there is one already. */
	constructor(setting: Scope, initialValue: unknown) {
		this.#setting = setting;
		this.#initialValue = initialValue;
		// Compact JSON, as put() stores.
		seedLocalEntries(this.#dataDir(), setting.fullId, (files) => files.open().set(setting.fullId, initialValue, 0));
	}

	/** For tests: fail the next command with `error`, for an answer the fake does not give by itself. */
	failNext(error: Error): void {
		this.#nextFailure = error;
	}

	send(command: GetParameterCommand): Promise<GetParameterCommandOutput>;
	send(command: PutParameterCommand): Promise<PutParameterCommandOutput>;
	async send(
		command: GetParameterCommand | PutParameterCommand,
	): Promise<GetParameterCommandOutput | PutParameterCommandOutput> {
		// Loaded here for the same reason as `Ssm.commands`.
		const { PutParameterCommand, ValidationException } = await import('@aws-sdk/client-ssm');
		if (this.#nextFailure) {
			const failure = this.#nextFailure;
			this.#nextFailure = undefined;
			throw failure;
		}

		const key = this.#setting.fullId;

		if (!(command instanceof PutParameterCommand)) {
			const Value = readLocalEntryJson(this.#dataDir(), key) ?? this.#initialJson();
			return { Parameter: { Name: command.input.Name, Value }, $metadata: { httpStatusCode: 200 } };
		}

		// The only caller is AppSettingRuntime.put(), so the value is JSON text.
		const { Value = '', Type } = command.input;
		const rejection = rejectionOf(Value, Type === 'SecureString');
		if (rejection) throw new ValidationException({ message: rejection, $metadata: { httpStatusCode: 400 } });
		await updateLocalEntries(this.#dataDir(), (files) => files.open().setJson(key, Value));
		return { Tier: 'Standard', $metadata: { httpStatusCode: 200 } };
	}

	/** The value while the entry is missing, for example after the user deleted the file. */
	#initialJson(): string {
		// Encoded under its key, as the entry is, for a `toJSON(key)` method. Empty when it has no JSON form.
		const key = this.#setting.fullId;
		return JSON.stringify({ [key]: this.#initialValue }).slice(JSON.stringify(key).length + 2, -1);
	}

	#dataDir(): string {
		return getMockDataDir(this.#setting, { root: true });
	}
}

/** Why SSM refuses a value for its size, in SSM's words, or `undefined` when it stores the value. */
function rejectionOf(value: string, encrypted: boolean): string | undefined {
	// Characters, although the documentation says 4 KB: SSM stores plain multibyte text of more than 4,096 bytes.
	if (value.length > MAX_VALUE_CHARACTERS) {
		return `Standard tier parameters support a maximum parameter value of ${MAX_VALUE_CHARACTERS} characters.`;
	}
	// An encrypted value also has a limit in bytes. SSM gives no reason when it is exceeded.
	if (encrypted && Buffer.byteLength(value) > MAX_SECRET_BYTES) return 'UnknownError';
	return undefined;
}
