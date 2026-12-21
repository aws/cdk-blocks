// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Mock↔AWS parity for `AppSetting`.
 *
 * Both entries run the shared `runtime.ts`, so this checks what is left to differ. Each contract case
 * (`test-support/contract.ts`) runs through the local entry, and through the AWS entry with
 * `SSMClient.send` answered by the same fake SSM. Both must reach the same outcome, and the request
 * the AWS entry sends is asserted too: exactly one for a value SSM decides on, none for a value the
 * block refuses itself.
 */

import assert from 'node:assert';
import { describe, mock, type TestContext, test } from 'node:test';
import { ApiNamespace, isBlocksError, registerSdkIdentifiers, Scope } from '@aws-cdk-blocks/core';
import { createLambdaHandler } from '@aws-cdk-blocks/core/lambda-handler';
import { type PutParameterCommandInput, SSMClient, TooManyUpdates, ValidationException } from '@aws-sdk/client-ssm';
import { FakeSsm } from './fake-ssm.js';
import { AppSetting as AwsAppSetting } from './index.aws.js';
import { AppSettingErrors, AppSetting as MockAppSetting } from './index.mock.js';
import {
	CONTRACT_CASES,
	CONTRACT_SETTINGS,
	type ContractCase,
	checkContractCase,
	okPrefixSchema,
} from './test-support/contract.js';
import type { AppSettingOptions } from './types.js';

let n = 0;
const uniqueId = () => `as-parity-${Date.now()}-${n++}`;

/** An AWS setting whose SSM is a fake one, and the `PutParameter` requests it sends. */
function awsSettingOnFake(t: TestContext, options: AppSettingOptions<unknown> & { name: string }) {
	const setting = new AwsAppSetting<unknown>(new Scope('app'), uniqueId(), options);
	const ssm = new FakeSsm(setting, options.value ?? 'generated');
	const puts: PutParameterCommandInput[] = [];
	t.mock.method(SSMClient.prototype, 'send', (command: Parameters<FakeSsm['send']>[0]) => {
		if ('Value' in command.input) puts.push(command.input);
		return ssm.send(command);
	});
	return { setting, ssm, puts };
}

/** The error `put()` throws, or `undefined`. */
const putError = (setting: { put(value: unknown): Promise<void> }, { value }: Pick<ContractCase, 'value'>) =>
	setting.put(value).then(
		() => undefined,
		(error: unknown) => error,
	);

describe('AppSetting.put() validates the same input the same way on mock and AWS', () => {
	for (const c of CONTRACT_CASES) {
		test(c.label, async (t) => {
			const options: AppSettingOptions<unknown> = CONTRACT_SETTINGS[c.setting];
			const name = `/${uniqueId()}`;
			const local = new MockAppSetting<unknown>(new Scope('app'), uniqueId(), { ...options, name });
			await checkContractCase(c, local);

			const { setting, puts } = awsSettingOnFake(t, { ...options, name });
			await checkContractCase(c, setting);

			if (c.refusedBy === 'block') {
				assert.strictEqual(puts.length, 0, 'the block refuses the value before it sends a request');
			} else {
				assert.deepStrictEqual(puts, [
					{
						Name: name,
						Value: JSON.stringify(c.value),
						Type: c.setting === 'secret' ? 'SecureString' : 'String',
						Overwrite: true,
					},
				]);
			}

			const [localError, awsError] = [await putError(local, c), await putError(setting, c)];
			assert.deepStrictEqual(
				awsError instanceof Error && awsError.message,
				localError instanceof Error && localError.message,
			);
			if (c.refusedBy === 'ssm') {
				assert.ok(localError instanceof Error && localError.cause instanceof Error);
				// The message reaches the client: it has neither SSM's text nor the value.
				assert.ok(!localError.message.includes(localError.cause.message), localError.message);
				assert.ok(!localError.message.includes(JSON.stringify(c.value)), localError.message);
				assert.ok(!Object.keys(localError).includes('cause'), 'cause must not be enumerable');
			}
		});
	}

	// SSM answers ValidationException for other parts of the request too, such as the parameter name or the
	// KMS key. The values are the largest and the closest to a double-brace expression that SSM stores.
	for (const c of [
		{ setting: 'plain', value: 'next' },
		{ setting: 'plain', value: 'a{{b' },
		{ setting: 'plain', value: '語'.repeat(4094) },
		{ setting: 'secret', value: 'a'.repeat(4094) },
	] as const) {
		test(`a ValidationException for a valid ${c.setting} value is thrown unchanged (${c.value.slice(0, 4)})`, async (t) => {
			const options: AppSettingOptions<unknown> = CONTRACT_SETTINGS[c.setting];
			const name = '/bad name';
			const local = new MockAppSetting<unknown>(new Scope('app'), uniqueId(), { ...options, name });
			const { setting } = awsSettingOnFake(t, { ...options, name });
			const rejection = new ValidationException({ message: 'Text from SSM', $metadata: {} });
			t.mock.method(FakeSsm.prototype, 'send', async () => {
				throw rejection;
			});
			assert.strictEqual(await putError(local, c), rejection);
			assert.strictEqual(await putError(setting, c), rejection);
		});
	}

	// The fake gives neither answer by itself (see DESIGN.md).
	for (const [ErrorClass, ssmText] of [
		[TooManyUpdates, 'There are concurrent updates for a resource that supports one update at a time.'],
		[ValidationException, 'Parameter name: can\'t be prefixed with "ssm" (case-insensitive).'],
	] as const) {
		test(`server code can recognise ${ErrorClass.name}, and a client gets none of it`, async (t) => {
			const { setting, ssm } = awsSettingOnFake(t, { name: `/${uniqueId()}`, value: 'init' });
			const seenByServer: unknown[] = [];
			t.mock.method(console, 'error', () => {}); // The handler logs the error it hides from the client.
			const api = new ApiNamespace(new Scope('app'), uniqueId(), () => ({
				async save() {
					ssm.failNext(new ErrorClass({ message: ssmText, $metadata: {} }));
					await setting.put('next').catch((error: unknown) => {
						seenByServer.push(error instanceof Error && error.name);
						throw error;
					});
				},
			}));
			const response = await createLambdaHandler(async () => ({ api }))({
				httpMethod: 'POST',
				path: '/cdk-blocks/api',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ jsonrpc: '2.0', method: 'api.save', params: [], id: 1 }),
				isBase64Encoded: false,
			});

			assert.deepStrictEqual(seenByServer, [ErrorClass.name]);
			assert.deepStrictEqual(JSON.parse(response.body).error, { code: 500, message: 'Internal error' });
			assert.strictEqual(await setting.get(), 'init');
		});
	}

	test('both entries use the parameter name registered at the time of the call', async (t) => {
		const options = { name: '/at-construction', value: 'x' };
		const local = new MockAppSetting(new Scope('app'), uniqueId(), options);
		registerSdkIdentifiers(local.fullId, { parameterName: '/registered-later' });
		await local.put('y');
		assert.strictEqual(await local.get(), 'y');

		const setting = new AwsAppSetting(new Scope('app'), uniqueId(), options);
		const names: unknown[] = [];
		t.mock.method(SSMClient.prototype, 'send', async (command: Parameters<FakeSsm['send']>[0]) => {
			names.push(command.input.Name);
			return { Parameter: { Value: '"y"' } };
		});
		registerSdkIdentifiers(setting.fullId, { parameterName: '/registered-later' });
		await setting.put('y');
		assert.strictEqual(await setting.get(), 'y');
		assert.deepStrictEqual(names, ['/registered-later', '/registered-later']);
	});

	test('the schema message wins when a value is both schema-invalid and oversized', async () => {
		const setting = new MockAppSetting<string>(new Scope('app'), uniqueId(), {
			value: 'ok-init',
			schema: okPrefixSchema,
		});
		await assert.rejects(() => setting.put('b'.repeat(5000)), /value must start with "ok"/);
	});

	test('stores the same validated JSON locally as it sends to SSM', async (t) => {
		const input = { toJSON: (key: string) => ({ enabled: key === '' }) };
		const scope = new Scope('app');
		const mockSetting = new MockAppSetting<unknown>(scope, uniqueId(), { value: { enabled: false } });
		const awsSetting = new AwsAppSetting<unknown>(scope, uniqueId(), { value: { enabled: false } });
		const values: string[] = [];
		t.mock.method(SSMClient.prototype, 'send', async (cmd: { input: { Value: string } }) => {
			values.push(cmd.input.Value);
			return {};
		});

		await awsSetting.put(input);
		await mockSetting.put(input);

		assert.deepStrictEqual(values, ['{"enabled":true}']);
		assert.deepStrictEqual(await mockSetting.get(), { enabled: true });
	});

	test('preserves raw JSON numbers when writing this or another setting', async (t) => {
		assert.ok('rawJSON' in JSON && typeof JSON.rawJSON === 'function');
		const { rawJSON } = JSON;
		const input = { numbers: [rawJSON('-0'), rawJSON('1e400')] };
		const scope = new Scope('app');
		const mockSetting = new MockAppSetting<unknown>(scope, uniqueId(), { value: {} });
		const awsSetting = new AwsAppSetting<unknown>(scope, uniqueId(), { value: {} });
		const values: string[] = [];
		t.mock.method(SSMClient.prototype, 'send', async (cmd: { input: { Value: string } }) => {
			values.push(cmd.input.Value);
			return {};
		});

		await awsSetting.put(input);
		await mockSetting.put(input);
		assert.deepStrictEqual(values, ['{"numbers":[-0,1e400]}']);
		const expected = { numbers: [-0, Infinity] };
		assert.deepStrictEqual(await mockSetting.get(), expected);

		const other = new MockAppSetting(scope, uniqueId(), { value: 'initial' });
		assert.deepStrictEqual(await mockSetting.get(), expected);
		await other.put('updated');
		assert.deepStrictEqual(await mockSetting.get(), expected);
		assert.strictEqual(await other.get(), 'updated');
	});

	// The fixed message must not quote the value: a circular TypeError names the
	// closing key, which on a secret setting could be sensitive. The engine
	// error is kept only as a non-enumerable `cause` for server-side logs.
	const selfRef = (): Record<string, unknown> => {
		const o: Record<string, unknown> = {};
		o.apiKey = o;
		return o;
	};
	for (const [what, make] of [
		['a circular object', selfRef],
		['a nested bigint', () => ({ apiKey: 1n })],
	] as const) {
		test(`a rejected ${what} is not quoted in the message`, async () => {
			const send = mock.method(SSMClient.prototype, 'send', async () => ({}));
			try {
				for (const Setting of [MockAppSetting, AwsAppSetting]) {
					const setting = new Setting<unknown>(new Scope('app'), uniqueId(), { secret: true });
					await assert.rejects(
						() => setting.put(make()),
						(e: unknown) => {
							assert.ok(isBlocksError(e, AppSettingErrors.ValidationFailed));
							const err = e as Error;
							assert.ok(!err.message.includes('apiKey'), `message quotes the key: ${err.message}`);
							assert.ok(err.cause instanceof TypeError, 'the engine error is kept as cause');
							assert.ok(!Object.keys(err).includes('cause'), 'cause must not be enumerable');
							return true;
						},
					);
				}
				assert.strictEqual(send.mock.callCount(), 0, 'a rejected value must not reach SSM');
			} finally {
				send.mock.restore();
			}
		});
	}
});
