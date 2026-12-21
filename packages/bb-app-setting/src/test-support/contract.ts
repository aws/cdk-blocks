// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What `AppSetting.put()` accepts and refuses, as one table of cases.
 *
 * It runs against the fake SSM in `parity.test.ts`, and against real SSM when the comprehensive test
 * app runs in a sandbox (`test-apps/comprehensive/test/app-setting.test.ts`). So a rule the fake gets
 * wrong fails there, and is then corrected in one place.
 */

import assert from 'node:assert';
import { isBlocksError } from '@aws-cdk-blocks/core';
import { AppSettingErrors } from '../errors.js';
import type { AppSettingOptions } from '../types.js';

/** Minimal Standard Schema that accepts only strings starting with `ok`. */
export const okPrefixSchema = {
	'~standard': {
		version: 1 as const,
		vendor: 'test',
		validate: (value: unknown) =>
			typeof value === 'string' && value.startsWith('ok')
				? { value }
				: { issues: [{ message: 'value must start with "ok"' }] },
	},
};

/** The settings the cases write to. */
export const CONTRACT_SETTINGS = {
	plain: { value: 'init' },
	secret: { secret: true },
	schema: { value: 'ok-init', schema: okPrefixSchema },
} satisfies Record<string, AppSettingOptions<unknown>>;

export interface ContractCase {
	label: string;
	setting: keyof typeof CONTRACT_SETTINGS;
	value: unknown;
	/** Who refuses the value with `ValidationFailed`: the block, before any request, or SSM. */
	refusedBy?: 'block' | 'ssm';
}

const circular: Record<string, unknown> = {};
circular.self = circular;

// `put()` stores the JSON form, so a string of length L is stored as L + 2 characters (quotes).
export const CONTRACT_CASES: readonly ContractCase[] = [
	{ label: 'a small value', setting: 'plain', value: 'next' },
	{ label: 'a small secret value', setting: 'secret', value: 'next' },
	{ label: 'an empty string', setting: 'plain', value: '' },
	// get() refuses an empty secret, so put() must not store one.
	{ label: 'an empty string for a secret', setting: 'secret', value: '', refusedBy: 'block' },
	{ label: 'an object', setting: 'plain', value: { nested: { enabled: true, list: [1, null] } } },

	// Size
	{ label: 'a value of 4096 characters', setting: 'plain', value: 'a'.repeat(4094) },
	{ label: 'a value of 4097 characters', setting: 'plain', value: 'a'.repeat(4095), refusedBy: 'block' },
	{ label: 'a secret value of 4096 characters', setting: 'secret', value: 'a'.repeat(4094) },
	{ label: 'a secret value of 4097 characters', setting: 'secret', value: 'a'.repeat(4095), refusedBy: 'ssm' },
	// SSM counts UTF-16 code units, so an emoji is two characters. A secret is also limited in bytes.
	{ label: 'multibyte text of 4096 characters', setting: 'plain', value: '語'.repeat(4094) },
	{ label: 'emoji of 4096 UTF-16 code units', setting: 'plain', value: '😀'.repeat(2047) },
	{ label: 'emoji of 4098 UTF-16 code units', setting: 'plain', value: '😀'.repeat(2048), refusedBy: 'block' },
	{ label: 'a multibyte secret of 4096 bytes', setting: 'secret', value: `${'語'.repeat(1364)}aa` },
	{ label: 'a multibyte secret of 4097 bytes', setting: 'secret', value: '語'.repeat(1365), refusedBy: 'ssm' },

	// Double braces, which SSM reserves for references to other parameters
	{ label: 'text in single braces', setting: 'plain', value: 'a{b}c' },
	{ label: 'text in double braces', setting: 'plain', value: 'a{{b}}', refusedBy: 'block' },
	{ label: 'text in double braces in a secret', setting: 'secret', value: 'a{{b}}', refusedBy: 'block' },
	{ label: 'empty double braces', setting: 'plain', value: '{{}}', refusedBy: 'block' },
	{ label: 'a reference inside an object', setting: 'plain', value: { url: '{{ssm:/app/url}}' }, refusedBy: 'block' },
	{
		label: 'double braces closed by the JSON of nested objects',
		setting: 'plain',
		value: { text: 'a{{', nested: { x: 1 } },
		refusedBy: 'block',
	},
	{ label: 'double braces that are not closed', setting: 'plain', value: 'a{{b' },
	{ label: 'double braces that close before they open', setting: 'plain', value: '}}a{{' },

	// Schema
	{ label: 'a schema-valid value', setting: 'schema', value: 'ok-next' },
	{ label: 'a schema-invalid value', setting: 'schema', value: 'bad', refusedBy: 'block' },
	{ label: 'a schema-invalid and oversized value', setting: 'schema', value: 'b'.repeat(5000), refusedBy: 'block' },

	// Values with no JSON form, so there is nothing to store
	...(['plain', 'secret'] as const).flatMap((setting) =>
		(
			[
				['undefined', undefined],
				['a function', () => 1],
				['a symbol', Symbol('s')],
				['a bigint', 1n],
				['a circular object', circular],
			] as const
		).map(([what, value]): ContractCase => ({ label: `${what} (${setting})`, setting, value, refusedBy: 'block' })),
	),
];

/** The cases a caller can send to a deployed app. The others never reach SSM. */
export const REMOTE_CONTRACT_CASES = CONTRACT_CASES.filter(({ value }) => {
	try {
		return JSON.stringify(value) !== undefined;
	} catch {
		return false;
	}
});

/**
 * Run one case: an accepted value reads back, and a refused one leaves the stored value unchanged.
 *
 * `get` receives the value the case expects to read. Real SSM can return the previous value right after a
 * write, so a caller that reads from it retries until it sees that value.
 */
export async function checkContractCase(
	{ value, refusedBy }: ContractCase,
	setting: { get(expected?: unknown): Promise<unknown>; put(value: unknown): Promise<unknown> },
): Promise<void> {
	if (!refusedBy) {
		await setting.put(value);
		assert.deepStrictEqual(await setting.get(value), value);
		return;
	}
	const before = await setting.get();
	await assert.rejects(
		() => setting.put(value),
		(error: unknown) => {
			assert.ok(isBlocksError(error, AppSettingErrors.ValidationFailed), String(error));
			return true;
		},
	);
	assert.deepStrictEqual(await setting.get(before), before);
}
