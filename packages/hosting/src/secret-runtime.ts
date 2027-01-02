// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Runtime resolvers for values referenced via {@link secret} / {@link config}.
 * Inside Hosting's deployed SSR/server compute (the only functions the locators
 * are wired into; the AWS CDK Blocks API backend uses the `Secret` / `AppSetting` blocks):
 *
 * - `getSecret('STRIPE_KEY')` fetches + decrypts from **AWS Secrets Manager**.
 * - `getConfig('FEATURE_FLAGS')` fetches from **SSM Parameter Store**.
 *
 * Each reads its own injected locator env var (`HOSTING_SECRET_PARAM_<KEY>` vs
 * `HOSTING_CONFIG_PARAM_<KEY>`), so the store is unambiguous per getter — no
 * runtime store hint needed.
 *
 * **Resolution order** for a key:
 *   1. `process.env[KEY]` — local dev; put the value in `.env.local` (the file `npm run dev` and
 *      `npm run sandbox` load; `.env` is not loaded there), no AWS call.
 *   2. the injected store locator — fetch, then cache.
 *
 * ⚠️ **Local-dev caveat:** step 1 keys off the bare `process.env[KEY]`, which is
 * NOT kind-prefixed — so if you declare both `secret('K')` and `config('K')`, a
 * single `.env.local` entry `K=…` satisfies BOTH `getSecret('K')` and `getConfig('K')`
 * locally. The per-kind namespace independence (secret ≠ config for the same key)
 * only holds on the deployed store path (step 2), where each getter reads its own
 * `HOSTING_SECRET_PARAM_*` / `HOSTING_CONFIG_PARAM_*` locator. Reusing the same key
 * name for both a secret and a config is best avoided for exactly this reason.
 *
 * **Cache lifetime.** By default a resolved value is cached for the life of the
 * process (rotation lands on the next cold start). Set `secretStore.cacheTtlSeconds`
 * / `configStore.cacheTtlSeconds` on the construct to inject a per-kind TTL so a
 * warm compute re-fetches after the TTL — rotation without a cold start.
 *
 * @module
 */

import type { StandardSchemaV1 } from '@standard-schema/spec';
import {
	type ConfigValue,
	cacheTtlEnvVarName,
	envVarNameForKind,
	fallbackEnvVarName,
	jsonFlagEnvVarName,
	type SecretValue,
	storeForKind,
	type ValueKind,
} from './secret.js';

function isNotFoundError(error: unknown): boolean {
	const name = (error as { name?: string })?.name;
	return name === 'ParameterNotFound' || name === 'ResourceNotFoundException';
}

/** A stalled body is a TimeoutError or an ECONNRESET ("aborted"), depending on the SDK version. */
function isNoAnswerError(error: unknown): boolean {
	const { name, code } = (error ?? {}) as { name?: string; code?: string };
	return name === 'TimeoutError' || code === 'ECONNRESET';
}

interface CacheEntry {
	/** The raw string. Readers of one key can want it parsed or not, so each read parses. */
	value: string;
	/** Epoch ms when this entry expires; `Infinity` = cache for the process life. */
	expiresAt: number;
}

/** Cache keyed by `${kind}:${key}` (secret and config namespaces are distinct). */
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<string>>();

const GETTER_NAME: Record<ValueKind, string> = { secret: 'getSecret', config: 'getConfig' };

function parseJson(kind: ValueKind, key: string, raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		throw new Error(
			`[hosting] ${GETTER_NAME[kind]}(${JSON.stringify(key)}): a schema was declared but the stored value is not valid JSON.`,
		);
	}
}

/**
 * When a marker declared a `schema`, the Hosting wiring sets a per-key JSON flag
 * env var; parse the stored string so the returned value matches the schema's
 * inferred type. Parse-only: a string key does not carry the schema to the runtime.
 */
function finalizeByKey(kind: ValueKind, key: string, raw: string): unknown {
	return process.env[jsonFlagEnvVarName(kind, key)] === undefined ? raw : parseJson(kind, key, raw);
}

function describeIssue({ message, path }: StandardSchemaV1.Issue): string {
	const at = path?.map((segment) => String(typeof segment === 'object' ? segment.key : segment)).join('.');
	return at ? `${at}: ${message}` : message;
}

/** The marker carries the schema, so parse whether or not the JSON flag is set (it is not in local dev). */
async function finalizeBySchema(
	kind: ValueKind,
	key: string,
	raw: string,
	schema: StandardSchemaV1<unknown>,
): Promise<unknown> {
	const parsed = parseJson(kind, key, raw);
	let result: StandardSchemaV1.Result<unknown>;
	try {
		result = await schema['~standard'].validate(parsed);
	} catch (error) {
		if (kind === 'config') throw error;
		// No `cause`: a refinement or transform can throw an error that quotes the secret.
		throw new Error(`[hosting] ${GETTER_NAME[kind]}(${JSON.stringify(key)}): its schema threw an error.`);
	}
	if (!result.issues) return result.value;
	// Schema libraries can quote the received value in an issue, so a secret's issues are not reported.
	const detail = kind === 'config' ? `: ${result.issues.map(describeIssue).join('; ')}` : '';
	throw new Error(
		`[hosting] ${GETTER_NAME[kind]}(${JSON.stringify(key)}): the stored value does not match its schema${detail}.`,
	);
}

function cacheTtlMs(kind: ValueKind): number {
	const raw = process.env[cacheTtlEnvVarName(kind)];
	if (!raw) return Number.POSITIVE_INFINITY;
	const seconds = Number(raw);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Number.POSITIVE_INFINITY;
}

/** Pluggable fetcher so tests can resolve without a live endpoint. */
type StoreFetcher = (locator: string, store: string) => Promise<string>;
let fetcherOverride: StoreFetcher | null = null;

/**
 * Without throwOnRequestTimeout the handler only logs a warning when the request times out.
 * requestTimeout covers the wait for the headers, socketTimeout a body that stalls.
 */
const READ_REQUEST_HANDLER = { requestTimeout: 5000, throwOnRequestTimeout: true, socketTimeout: 5000 };

async function defaultFetcher(locator: string, store: string): Promise<string> {
	if (store === 'secrets-manager') {
		const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
		const client = new SecretsManagerClient({
			region: process.env.AWS_REGION,
			requestHandler: READ_REQUEST_HANDLER,
			maxAttempts: 3,
		});
		const result = await client.send(new GetSecretValueCommand({ SecretId: locator }));
		const value = result.SecretString;
		if (value === undefined || value === null) {
			throw new Error(`[hosting] secret "${locator}" has no string value.`);
		}
		return value;
	}

	const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm');
	const client = new SSMClient({
		region: process.env.AWS_REGION,
		requestHandler: READ_REQUEST_HANDLER,
		maxAttempts: 3,
	});
	const result = await client.send(new GetParameterCommand({ Name: locator, WithDecryption: true }));
	const value = result.Parameter?.Value;
	if (value === undefined || value === null) {
		throw new Error(`[hosting] parameter "${locator}" exists but has no value.`);
	}
	return value;
}

/** Shared resolver for both kinds: the raw string, from the cache, the environment or the store. */
async function resolveRaw(kind: ValueKind, key: string): Promise<string> {
	const cacheKey = `${kind}:${key}`;
	const cached = cache.get(cacheKey);
	if (cached !== undefined && Date.now() < cached.expiresAt) return cached.value;

	// 1. Plaintext already in env (local dev).
	const direct = process.env[key];
	if (direct !== undefined) {
		cache.set(cacheKey, { value: direct, expiresAt: Number.POSITIVE_INFINITY });
		return direct;
	}

	// 2. Store locator injected by the Hosting wiring.
	const envName = envVarNameForKind(kind, key);
	const locator = process.env[envName];
	if (!locator) {
		const getter = GETTER_NAME[kind];
		const block = kind === 'secret' ? 'Secret' : 'AppSetting';
		throw new Error(
			`[hosting] ${getter}(${JSON.stringify(key)}): no value found. ` +
				`process.env.${key} is not set, and this function has no ${kind} store locator (${envName}). ` +
				`${kind}(${JSON.stringify(key)}) in Hosting props wires the locator into Hosting's deployed ` +
				`SSR/server functions only, not into the AWS CDK Blocks API backend or a sandbox. ` +
				`For local dev, set ${key} in .env.local. In AWS CDK Blocks API code, use the ${block} block instead.`,
		);
	}
	const store = storeForKind(kind);
	const fallbackLocator = process.env[fallbackEnvVarName(envName)];

	const existing = inFlight.get(cacheKey);
	if (existing) return existing;

	const fetcher = fetcherOverride ?? defaultFetcher;
	const promise = fetcher(locator, store)
		.catch((error: unknown) => {
			if (fallbackLocator && isNotFoundError(error)) return fetcher(fallbackLocator, store);
			throw error;
		})
		.catch((error: unknown) => {
			if (!isNoAnswerError(error)) throw error;
			// No `cause`: the SDK error carries `$metadata` and the raw response, which can hold part of the value.
			const getter = GETTER_NAME[kind];
			const service = kind === 'secret' ? 'AWS Secrets Manager' : 'SSM Parameter Store';
			throw new Error(
				`[hosting] ${getter}(${JSON.stringify(key)}): ${service} sent no complete answer in three attempts ` +
					`(each ends after 5 s without data). If this function runs in a VPC, check that it has a route ` +
					`to the service (a NAT gateway or a VPC endpoint).`,
			);
		})
		.then((raw) => {
			const ttl = cacheTtlMs(kind);
			const expiresAt = ttl === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Date.now() + ttl;
			cache.set(cacheKey, { value: raw, expiresAt });
			return raw;
		})
		.finally(() => {
			inFlight.delete(cacheKey);
		});
	inFlight.set(cacheKey, promise);
	return promise;
}

/** Resolve a key or a marker to the value its getter returns. */
async function readValue(kind: ValueKind, ref: string | SecretValue | ConfigValue): Promise<unknown> {
	const key = typeof ref === 'string' ? ref : ref.key;
	const raw = await resolveRaw(kind, key);
	try {
		if (typeof ref === 'string') return finalizeByKey(kind, key, raw);
		return ref.schema ? await finalizeBySchema(kind, key, raw, ref.schema) : raw;
	} catch (error) {
		// Without this, a corrected value would not be read until the cache entry expires.
		cache.delete(`${kind}:${key}`);
		throw error;
	}
}

/**
 * Type-safe key registry for {@link getSecret} — **empty by default**, populated by
 * declaration merging (module augmentation). When it has no members, `getSecret`
 * accepts any `string` (the loose default); once keys are merged in, `getSecret`
 * narrows to exactly those keys, giving editor autocomplete and a compile error on
 * a typo. Nothing else changes — the value is still fetched from Secrets Manager at
 * runtime.
 *
 * You normally never write this by hand: `npm run typegen` scans your app's
 * `secret('...')` calls and generates a `.d.ts` that augments it. To do it manually:
 *
 * ```ts
 * declare module '@aws-cdk-blocks/hosting' {
 *   interface HostingSecretRegistry {
 *     STRIPE_KEY: string;
 *   }
 * }
 * ```
 *
 * @see {@link HostingConfigRegistry} for the `config()` / `getConfig` counterpart.
 */
// biome-ignore lint/suspicious/noEmptyInterface: intentionally empty — customers/codegen augment it via declaration merging.
export interface HostingSecretRegistry {}

/**
 * Type-safe key registry for {@link getConfig} — the SSM/`config()` counterpart to
 * {@link HostingSecretRegistry}. Empty by default (any `string`); augment it (via
 * `npm run typegen` or by hand) to narrow `getConfig` to your declared config keys.
 */
// biome-ignore lint/suspicious/noEmptyInterface: intentionally empty — customers/codegen augment it via declaration merging.
export interface HostingConfigRegistry {}

/**
 * The key type accepted by {@link getSecret}: the union of registered secret keys,
 * or the open `string` when the registry is empty (unadopted apps keep the loose
 * DX). `Extract<…, string>` keeps it cast-free (registry keys are always strings).
 */
export type SecretKey = keyof HostingSecretRegistry extends never
	? string
	: Extract<keyof HostingSecretRegistry, string>;

/** The key type accepted by {@link getConfig} — see {@link SecretKey}. */
export type ConfigKey = keyof HostingConfigRegistry extends never
	? string
	: Extract<keyof HostingConfigRegistry, string>;

/**
 * The resolved value type for a secret `key`: the schema's inferred output type
 * when `secret(key, { schema })` was declared (typegen inlines it into the
 * registry), otherwise `string`. Falls back to `string` for an unadopted app.
 */
export type SecretValueOf<K extends SecretKey> = keyof HostingSecretRegistry extends never
	? string
	: K extends keyof HostingSecretRegistry
		? HostingSecretRegistry[K]
		: string;

/** The resolved value type for a config `key` — see {@link SecretValueOf}. */
export type ConfigValueOf<K extends ConfigKey> = keyof HostingConfigRegistry extends never
	? string
	: K extends keyof HostingConfigRegistry
		? HostingConfigRegistry[K]
		: string;

/**
 * Resolve a **secret** (AWS Secrets Manager) at runtime from the marker that declares it.
 *
 * The type comes from the marker, with no generated file: the schema's output type, or
 * `string` without a schema. With a schema, the value is JSON-parsed and validated on
 * each read, also in local development. The value is looked up as in the string-key form.
 *
 * Declare the marker in a module that both the infra and the server code import. Import
 * `secret` there from `@aws-cdk-blocks/hosting`, not from a `/cdk` entry, which would
 * bring the CDK into the server bundle.
 *
 * @param marker - The value returned by `secret('<key>')`. Also pass it to `Hosting` `environment`.
 * @returns The validated value when the marker has a schema, else the decrypted string.
 * @throws If no value is found, the store does not answer, or the value is not JSON that matches the schema.
 *
 * @example
 * ```ts
 * export const stripeKey = secret('STRIPE_KEY');   // values.ts
 * environment: { STRIPE_KEY: stripeKey }           // infra
 * const key = await getSecret(stripeKey);          // server code
 * ```
 */
export function getSecret<T>(marker: SecretValue<T>): Promise<T>;
/**
 * Resolve a **secret** (AWS Secrets Manager) at runtime.
 *
 * **Local development.** Reads `process.env.KEY` first, so a local env file supplies
 * the value with no AWS call: `.env.local` for the CDK Blocks backend, which is the file
 * `npm run dev` and `npm run sandbox` load (`.env` is not loaded there). Next.js SSR
 * code under `next dev` also sees `.env`, because Next loads it. On a deployed
 * function it falls through to fetching the wired secret from Secrets Manager.
 *
 * **Type safety.** `key` is typed as {@link SecretKey}: by default any `string`, but
 * once you run `npm run typegen` (which generates a `.d.ts` augmenting
 * {@link HostingSecretRegistry} from your `secret('...')` calls) it narrows to your
 * declared keys — autocomplete, and a typo is a compile error. When you declared a
 * `schema` (`secret('K', { schema })`), the **return type is the schema's inferred
 * output** and the value is **JSON-parsed** at runtime; otherwise it is `string`.
 *
 * @param key - The logical name, exactly as passed to `secret('<key>')`.
 * @returns The value — parsed to the schema's type when a schema was declared, else the decrypted string.
 * @throws If the key is neither in `process.env` nor backed by an injected locator, or if the store does not answer.
 */
export function getSecret<K extends SecretKey>(key: K): Promise<SecretValueOf<K>>;
export function getSecret(ref: string | SecretValue): Promise<unknown> {
	return readValue('secret', ref);
}

/**
 * Resolve a **config** value (SSM Parameter Store) at runtime from the marker that declares
 * it. The type comes from the marker, and a schema also validates the value: see the
 * marker form of {@link getSecret}.
 *
 * @param marker - The value returned by `config('<key>')`. Also pass it to `Hosting` `environment`.
 * @returns The validated value when the marker has a schema, else the string.
 * @throws If no value is found, the store does not answer, or the value is not JSON that matches the schema.
 *
 * @example
 * ```ts
 * export const flags = config('FLAGS', { schema: z.object({ beta: z.boolean() }) }); // values.ts
 * environment: { FLAGS: flags }                                                      // infra
 * const { beta } = await getConfig(flags);                                           // server code
 * ```
 */
export function getConfig<T>(marker: ConfigValue<T>): Promise<T>;
/**
 * Resolve a **config** value (SSM Parameter Store) at runtime. Same resolution
 * order as {@link getSecret} (env-first for local dev, then the injected locator).
 *
 * **Type safety.** `key` is typed as {@link ConfigKey} — any `string` by default,
 * narrowing to your declared config keys after `npm run typegen` (see {@link getSecret}).
 * With `config('K', { schema })` the return type is the schema's inferred output and
 * the value is JSON-parsed at runtime — no `JSON.parse(...)` and no `any`.
 *
 * @param key - The logical name, exactly as passed to `config('<key>')`.
 * @returns The value — parsed to the schema's type when a schema was declared, else the string.
 * @throws If the key is neither in `process.env` nor backed by an injected locator, or if the store does not answer.
 */
export function getConfig<K extends ConfigKey>(key: K): Promise<ConfigValueOf<K>>;
export function getConfig(ref: string | ConfigValue): Promise<unknown> {
	return readValue('config', ref);
}

/** Reset cached values and any fetcher override. **For testing only.** */
export function _resetSecretCache(): void {
	cache.clear();
	inFlight.clear();
	fetcherOverride = null;
}

/** Override the fetcher. **For testing only.** */
export function _setSecretFetcher(fetcher: StoreFetcher | null): void {
	fetcherOverride = fetcher;
}
