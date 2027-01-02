// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, Socket } from 'node:net';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
// Loaded up front: secret-runtime.ts imports them lazily, which would eat into the loop bounds.
import '@aws-sdk/client-secrets-manager';
import '@aws-sdk/client-ssm';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { z } from 'zod';
import {
	type ConfigValue,
	config,
	configEnvVarName,
	jsonFlagEnvVarName,
	type ManagedValueOptions,
	secret,
	secretEnvVarName,
} from './secret.js';
import { _resetSecretCache, _setSecretFetcher, getConfig, getSecret } from './secret-runtime.js';

void describe('getSecret() / getConfig() runtime resolvers', () => {
	const envBackup = { ...process.env };
	beforeEach(() => _resetSecretCache());
	afterEach(() => {
		process.env = { ...envBackup };
		_resetSecretCache();
	});

	void it('JSON-parses the value when the schema (JSON) flag is set — from the store', async () => {
		delete process.env.FLAGS;
		process.env[configEnvVarName('FLAGS')] = '/blocks/config/FLAGS';
		process.env[jsonFlagEnvVarName('config', 'FLAGS')] = '1';
		_setSecretFetcher(async () => JSON.stringify({ beta: true, count: 3 }));
		assert.deepStrictEqual(await getConfig('FLAGS'), { beta: true, count: 3 });
	});

	void it('JSON-parses the value when the flag is set — from process.env (local dev)', async () => {
		process.env.FLAGS = JSON.stringify({ beta: false });
		process.env[jsonFlagEnvVarName('config', 'FLAGS')] = '1';
		assert.deepStrictEqual(await getConfig('FLAGS'), { beta: false });
	});

	void it('returns the raw string when no flag is set (no schema)', async () => {
		process.env.RAW = '{"looks":"like json"}';
		delete process.env[jsonFlagEnvVarName('config', 'RAW')];
		assert.strictEqual(await getConfig('RAW'), '{"looks":"like json"}');
	});

	void it('throws a clear error when a flagged value is not valid JSON', async () => {
		process.env.BADJSON = 'not json';
		process.env[jsonFlagEnvVarName('config', 'BADJSON')] = '1';
		await assert.rejects(getConfig('BADJSON'), /not valid JSON/);
	});

	void it('a marker with a schema is parsed, validated and typed without the JSON flag', async () => {
		const flags = config('FLAGS', { schema: z.object({ at: z.coerce.date(), beta: z.boolean().default(false) }) });
		process.env.FLAGS = '{"at":"2026-01-02T00:00:00Z"}';
		const value = await getConfig(flags);
		const at: Date = value.at;
		const beta: boolean = value.beta;
		assert.deepStrictEqual([at, beta], [new Date('2026-01-02T00:00:00Z'), false]);
		// @ts-expect-error the schema has no such property
		void value.missing;
	});

	void it('a marker without a schema returns the string', async () => {
		process.env.STRIPE_KEY = '123';
		const value: string = await getSecret(secret('STRIPE_KEY'));
		assert.strictEqual(value, '123');
	});

	void it('rejects a marker of the other store at compile time, and accepts an unparameterized one', () => {
		// Never called: only the types matter.
		const typeOnly = async () => {
			// @ts-expect-error a config() marker is not a secret
			await getSecret(config('FLAGS'));
			// @ts-expect-error a secret() marker is not a config value
			await getConfig(secret('STRIPE_KEY'));
			const loose: ConfigValue = config('FLAGS', { schema: z.object({ beta: z.boolean() }) });
			const value: unknown = await getConfig(loose);
			return value;
		};
		assert.ok(typeOnly);
	});

	void it('types a marker as something other than a string only when a schema is passed', () => {
		// Never called: only the types matter.
		const typeOnly = async (
			options: { schema?: StandardSchemaV1<unknown, Date> },
			widened: ManagedValueOptions,
			maybe: { schema: StandardSchemaV1<unknown, Date> } | undefined,
		) => {
			// @ts-expect-error a type argument is not a schema
			config<Date>('X');
			// @ts-expect-error a type argument is not a schema
			secret<Date>('X');
			// @ts-expect-error a type argument does not stand in for the options
			config<{ schema: StandardSchemaV1<unknown, Date> }>('X');
			// @ts-expect-error a type argument does not stand in for the options
			secret<{ schema: StandardSchemaV1<unknown, Date> }>('X');
			// @ts-expect-error no schema, so the value is a string
			const annotated: ConfigValue<Date> = config('X');
			// @ts-expect-error the schema can be absent, so the value can be a string
			const onlyDate: Date = await getConfig(config('X', options));
			const either: Date | string = await getSecret(secret('X', options));
			// @ts-expect-error the options can be absent, so the value can be a string
			const maybeConfig: Date = await getConfig(config('X', maybe));
			// @ts-expect-error the options can be absent, so the value can be a string
			const maybeSecret: Date = await getSecret(secret('X', maybe));
			const maybeEither: Date | string = await getConfig(config('X', maybe));
			// @ts-expect-error the options can hold a schema of any type
			const onlyString: string = await getConfig(config('X', widened));
			const omitted: string = await getConfig(config('X', undefined));
			const inline: Date = await getConfig(config('X', { schema: z.coerce.date() }));
			return [annotated, onlyDate, either, maybeConfig, maybeSecret, maybeEither, onlyString, omitted, inline];
		};
		assert.ok(typeOnly);
	});

	void it('reports a config schema mismatch, and never quotes a secret', async () => {
		const quoting = z.string().refine(() => false, { error: (issue) => `received ${issue.input}` });
		process.env.MODE = '"open"';
		process.env.TOKEN = '"s3cr3t"';
		await assert.rejects(
			getConfig(config('MODE', { schema: quoting })),
			/getConfig\("MODE"\): the stored value does not match its schema: received open\./,
		);
		await assert.rejects(getSecret(secret('TOKEN', { schema: quoting })), (err: Error) => {
			assert.strictEqual(
				err.message,
				'[hosting] getSecret("TOKEN"): the stored value does not match its schema.',
			);
			assert.strictEqual(err.cause, undefined);
			return true;
		});
	});

	void it('hides what a secret schema throws, sync or async, and passes on what a config schema throws', async () => {
		process.env.TOKEN = '"s3cr3t"';
		const throwing = z.string().refine((value) => {
			throw new Error(value);
		});
		// Not a zod async transform: zod itself also leaves an unhandled rejection for that one.
		const rejecting: StandardSchemaV1<unknown, string> = {
			'~standard': { version: 1, vendor: 'test', validate: (value) => Promise.reject(new Error(String(value))) },
		};
		for (const schema of [throwing, rejecting]) {
			await assert.rejects(getSecret(secret('TOKEN', { schema })), (err: Error) => {
				assert.strictEqual(err.message, '[hosting] getSecret("TOKEN"): its schema threw an error.');
				assert.strictEqual(err.cause, undefined);
				assert.ok(!String(err.stack).includes('s3cr3t'));
				return true;
			});
			await assert.rejects(getConfig(config('TOKEN', { schema })), { message: 's3cr3t' });
		}
	});

	void it('fetches again after a value that does not match, and once for a marker and a string key', async () => {
		delete process.env.FLAGS;
		process.env[configEnvVarName('FLAGS')] = '/blocks/config/FLAGS';
		const flags = config('FLAGS', { schema: z.object({ beta: z.boolean() }) });
		const stored = ['{"beta":"yes"}', '{"beta":true}'];
		let calls = 0;
		_setSecretFetcher(async () => stored[calls++]);
		await assert.rejects(getConfig(flags), /does not match its schema: beta: /);
		assert.deepStrictEqual(await getConfig(flags), { beta: true });
		assert.strictEqual(await getConfig('FLAGS'), '{"beta":true}');
		assert.strictEqual(calls, 2);
	});

	void it('resolves from process.env first (local dev)', async () => {
		process.env.STRIPE_KEY = 'sk_local';
		_setSecretFetcher(async () => {
			throw new Error('should not fetch when env is present');
		});
		assert.strictEqual(await getSecret('STRIPE_KEY'), 'sk_local');
	});

	void it('getSecret fetches from Secrets Manager via HOSTING_SECRET_PARAM_*', async () => {
		delete process.env.STRIPE_KEY;
		process.env[secretEnvVarName('STRIPE_KEY')] = 'blocks/secrets/STRIPE_KEY';
		const seen: Array<[string, string]> = [];
		_setSecretFetcher(async (loc, store) => {
			seen.push([loc, store]);
			return 'sk_live';
		});
		assert.strictEqual(await getSecret('STRIPE_KEY'), 'sk_live');
		assert.deepStrictEqual(seen, [['blocks/secrets/STRIPE_KEY', 'secrets-manager']]);
	});

	void it('getConfig fetches from SSM via HOSTING_CONFIG_PARAM_*', async () => {
		delete process.env.FLAGS;
		process.env[configEnvVarName('FLAGS')] = '/blocks/config/FLAGS';
		const seen: Array<[string, string]> = [];
		_setSecretFetcher(async (loc, store) => {
			seen.push([loc, store]);
			return '{"a":1}';
		});
		assert.strictEqual(await getConfig('FLAGS'), '{"a":1}');
		assert.deepStrictEqual(seen, [['/blocks/config/FLAGS', 'ssm']]);
	});

	void it('secret and config namespaces are independent (same key, different stores)', async () => {
		delete process.env.K;
		process.env[secretEnvVarName('K')] = 'p/secrets/K';
		process.env[configEnvVarName('K')] = '/p/config/K';
		_setSecretFetcher(async (_loc, store) => (store === 'secrets-manager' ? 'the-secret' : 'the-config'));
		assert.strictEqual(await getSecret('K'), 'the-secret');
		assert.strictEqual(await getConfig('K'), 'the-config');
	});

	void it('caches (second call does not re-fetch)', async () => {
		delete process.env.STRIPE_KEY;
		process.env[secretEnvVarName('STRIPE_KEY')] = 'blocks/secrets/STRIPE_KEY';
		let calls = 0;
		_setSecretFetcher(async () => {
			calls += 1;
			return 'v';
		});
		await getSecret('STRIPE_KEY');
		await getSecret('STRIPE_KEY');
		assert.strictEqual(calls, 1);
	});

	void it('throws an error that names the getter, the locator and where the value can be read', async () => {
		delete process.env.MISSING;
		delete process.env[secretEnvVarName('MISSING')];
		delete process.env[configEnvVarName('MISSING')];
		await assert.rejects(getSecret('MISSING'), (err: Error) => {
			assert.match(err.message, /^\[hosting\] getSecret\("MISSING"\): no value found\./);
			assert.ok(err.message.includes(secretEnvVarName('MISSING')));
			assert.match(err.message, /not into the AWS CDK Blocks API backend or a sandbox/);
			assert.match(err.message, /set MISSING in \.env\.local/);
			assert.match(err.message, /use the Secret block instead\.$/);
			return true;
		});
		await assert.rejects(getConfig('MISSING'), (err: Error) => {
			assert.match(err.message, /^\[hosting\] getConfig\("MISSING"\): no value found\./);
			assert.ok(err.message.includes(configEnvVarName('MISSING')));
			assert.match(err.message, /use the AppSetting block instead\.$/);
			return true;
		});
	});

	void it('falls back to the shared locator on a stage not-found', async () => {
		delete process.env.STRIPE_KEY;
		const env = secretEnvVarName('STRIPE_KEY');
		process.env[env] = 'p/secrets/prod/STRIPE_KEY';
		process.env[`${env}_FALLBACK`] = 'p/secrets/STRIPE_KEY';
		const seen: string[] = [];
		_setSecretFetcher(async (loc) => {
			seen.push(loc);
			if (loc === 'p/secrets/prod/STRIPE_KEY') {
				const e = new Error('missing');
				e.name = 'ResourceNotFoundException';
				throw e;
			}
			return 'shared';
		});
		assert.strictEqual(await getSecret('STRIPE_KEY'), 'shared');
		assert.deepStrictEqual(seen, ['p/secrets/prod/STRIPE_KEY', 'p/secrets/STRIPE_KEY']);
	});

	void it('does not fall back to the shared locator when the stage read times out', async () => {
		delete process.env.STRIPE_KEY;
		const env = secretEnvVarName('STRIPE_KEY');
		process.env[env] = 'p/secrets/prod/STRIPE_KEY';
		process.env[`${env}_FALLBACK`] = 'p/secrets/STRIPE_KEY';
		const seen: string[] = [];
		_setSecretFetcher(async (loc) => {
			seen.push(loc);
			throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
		});
		await assert.rejects(getSecret('STRIPE_KEY'), /getSecret\("STRIPE_KEY"\): .*no complete answer/);
		assert.deepStrictEqual(seen, ['p/secrets/prod/STRIPE_KEY']);
	});

	void it('re-fetches after the per-kind TTL elapses', async () => {
		delete process.env.STRIPE_KEY;
		process.env[secretEnvVarName('STRIPE_KEY')] = 'p/secrets/STRIPE_KEY';
		process.env.HOSTING_SECRET_CACHE_TTL = '1';
		let calls = 0;
		_setSecretFetcher(async () => {
			calls += 1;
			return `v${calls}`;
		});
		assert.strictEqual(await getSecret('STRIPE_KEY'), 'v1');
		assert.strictEqual(await getSecret('STRIPE_KEY'), 'v1');
		await new Promise((r) => setTimeout(r, 1100));
		assert.strictEqual(await getSecret('STRIPE_KEY'), 'v2');
		assert.strictEqual(calls, 2);
	});
});

void describe('a store that does not send a complete answer', () => {
	const envBackup = { ...process.env };
	let server: Server;
	let requests: number;

	async function startStore(answer: (res: ServerResponse) => void): Promise<void> {
		requests = 0;
		server = createServer((_req, res) => {
			requests++;
			answer(res);
		});
		await once(server.listen(0, '127.0.0.1'), 'listening');
		delete process.env.AWS_PROFILE; // it wins over the key pair below
		Object.assign(process.env, {
			AWS_CONFIG_FILE: '/dev/null',
			AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
			AWS_REGION: 'us-east-1',
			AWS_ACCESS_KEY_ID: 'AKIDTEST',
			AWS_SECRET_ACCESS_KEY: 'secret',
			AWS_ENDPOINT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			[secretEnvVarName('SILENT')]: 'locator',
			[configEnvVarName('SILENT')]: 'locator',
		});
	}

	beforeEach(() => _resetSecretCache());
	afterEach(() => {
		mock.timers.reset();
		mock.restoreAll();
		process.env = { ...envBackup };
		_resetSecretCache();
		server.closeAllConnections();
		server.close();
	});

	for (const { name, read, message } of [
		{
			name: 'getSecret',
			read: () => getSecret('SILENT'),
			message: /^\[hosting\] getSecret\("SILENT"\): AWS Secrets Manager sent no complete answer .*VPC endpoint/,
		},
		{
			name: 'getConfig',
			read: () => getConfig('SILENT'),
			message: /^\[hosting\] getConfig\("SILENT"\): SSM Parameter Store sent no complete answer .*VPC endpoint/,
		},
	]) {
		void it(`${name} fails after three attempts of 5 s when no answer starts`, async () => {
			await startStore(() => {});
			mock.method(Socket.prototype, 'setTimeout', function (this: Socket) {
				return this; // only the request timeout may end an attempt here
			});
			mock.timers.enable({ apis: ['setTimeout'] });
			let outcome: unknown;
			void read().then(
				() => (outcome = 'resolved'),
				(error: unknown) => (outcome = error),
			);
			// The test runner's own timeout cannot stop a loop, so the loops carry the bound.
			const deadline = performance.now() + 10_000;
			for (let attempt = 1; attempt <= 3; attempt++) {
				while (requests < attempt) {
					assert.ok(performance.now() < deadline, `attempt ${attempt} never started: ${outcome}`);
					mock.timers.tick(1); // the backoff between attempts
					await nextTurn();
				}
				assert.strictEqual(outcome, undefined);
				mock.timers.tick(5000);
			}
			while (outcome === undefined) {
				assert.ok(performance.now() < deadline, 'the read did not end after attempt 3');
				await nextTurn();
			}
			assert.match((outcome as Error).message, message);
			assert.strictEqual(requests, 3);
		});

		void it(`${name} fails after three attempts when the body stalls for 5 s`, { timeout: 10_000 }, async () => {
			await startStore((res) => res.writeHead(200, { 'Content-Length': 100 }).write('{"SecretString":"part'));
			const setIdleTimeout = Socket.prototype.setTimeout;
			mock.method(Socket.prototype, 'setTimeout', function (this: Socket, ms: number, onIdle?: () => void) {
				return setIdleTimeout.call(this, ms / 10, onIdle);
			});
			await assert.rejects(read(), (error: Error) => {
				assert.match(error.message, message);
				assert.deepStrictEqual(Object.keys(error), [], 'no SDK metadata');
				assert.strictEqual(error.cause, undefined);
				return true;
			});
			assert.strictEqual(requests, 3);
		});
	}
});
