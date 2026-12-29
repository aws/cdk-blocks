// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Helpers of headless runs (`submit()` / `getRun()` / `cancelRun()`), shared by the runtime
 * (agent.ts) and the CDK layer (index.cdk.ts). Internal: not in the package's export map.
 *
 * A run is stored as one item of the `runs` KVStore (see `runRecordSchema`), and its result as
 * one JSON object in the session bucket under {@link RUN_RESULT_PREFIX}. Every state change is a
 * conditional write on the fields it read, so the runner, `getRun()`'s lost detection and
 * `cancelRun()` never overwrite each other's decision.
 */

import { createHash, randomUUID } from 'node:crypto';
import { AgentErrors, blocksAgentError } from './errors.js';
import type { AgentRunsConfig } from './types.js';

/**
 * Key prefix of run results in the session bucket. The CDK layer expires it (index.cdk.ts). The
 * dot keeps it apart from session snapshots, as for the turn outcomes (see turn-outcomes.ts).
 */
export const RUN_RESULT_PREFIX = 'bb-agent.runs/';

/** Days before S3 expires a run result, and before the run record's TTL deletes the record. */
export const RUN_RETENTION_DAYS = 30;

export const RUN_RETENTION_MS = RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Default of `AgentRunsConfig.heartbeatSeconds`. */
export const DEFAULT_HEARTBEAT_SECONDS = 30;

/** Default of `AgentRunsConfig.lostAfterSeconds`: six missed heartbeats. */
export const DEFAULT_LOST_AFTER_SECONDS = 180;

/** Largest `submit()` input and context (as JSON), in bytes. Keeps the record well under DynamoDB's 400 KB. */
export const MAX_RUN_PAYLOAD_BYTES = 64 * 1024;

/** Largest `timeoutMinutes`: the 8-hour AgentCore session a run executes in. */
export const MAX_RUN_TIMEOUT_MINUTES = 480;

/** Default of `WaitForRunOptions.timeoutSeconds`. */
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 600;

/** Default of `WaitForRunOptions.pollIntervalSeconds`. */
export const DEFAULT_WAIT_POLL_SECONDS = 2;

/** Longest `idempotencyKey`, `sessionKey` and `owner`. */
export const MAX_RUN_KEY_LENGTH = 512;

/** Default of `AgentRunsConfig.maxAttempts`. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** Default and largest `listRuns()` page size. */
export const DEFAULT_LIST_RUNS_LIMIT = 25;
export const MAX_LIST_RUNS_LIMIT = 100;

/**
 * The owner stored for a run submitted without `owner`, so every run sits in one partition of the
 * `byOwner` index. The `bb-agent.` prefix is reserved: `submit()` refuses an `owner` that starts
 * with it, so no caller-chosen owner can name this partition.
 */
export const DEFAULT_RUN_OWNER = 'bb-agent.default';

/** Prefix of owner values reserved for the agent itself (see {@link DEFAULT_RUN_OWNER}). */
export const RESERVED_OWNER_PREFIX = 'bb-agent.';

/** The format of every id `runIdFor()` mints. Anything else is never used as a key. */
const RUN_ID = /^run-[0-9a-f]{32}$/;

/**
 * The run id for a submission. With an idempotency key it is derived from the owner and the key,
 * so a repeated submit by the same owner addresses the same record, and the same key used by two
 * owners addresses two records; without a key it is random.
 */
export function runIdFor(owner: string, idempotencyKey?: string): string {
	if (idempotencyKey === undefined) return `run-${randomUUID().replaceAll('-', '')}`;
	// Hashed as a JSON array, as sessionIdFor hashes [userId, conversationId], so no choice of
	// owner and key can produce another pair's input.
	return `run-${createHash('sha256').update(JSON.stringify(['bb-agent.run', owner, idempotencyKey])).digest('hex').slice(0, 32)}`;
}

/**
 * JSON text of `value` with object keys sorted at every level, so two payloads that differ only in
 * key order hash the same. `undefined` fields are dropped, as JSON.stringify drops them.
 */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) => {
		if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
		return Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]));
	});
}

/**
 * SHA-256 of a submission's payload (`input` and the context's JSON value). A repeated submit with
 * the same idempotency key must send the same payload; see `submit()`.
 */
export function runPayloadHash(input: string, context: unknown): string {
	return createHash('sha256').update(canonicalJson({ input, context: context ?? null })).digest('hex');
}

/** Whether `value` has the format of a run id. */
export function isRunId(value: unknown): value is string {
	return typeof value === 'string' && RUN_ID.test(value);
}

/** Key of a run attempt's result in the session bucket. */
export function runResultKey(runId: string, attempt: number): string {
	return `${RUN_RESULT_PREFIX}${runId}/${attempt}.json`;
}

/**
 * The Strands session id of a run's `sessionKey`. Hashed so any key maps to a fixed-length id in
 * Strands' `[a-z0-9_-]` alphabet. The `r-` prefix and the domain tag keep it apart from
 * conversation ids (UUIDs) and from the `u-` ids of user-scoped `inferenceOnly` sessions.
 */
export function runSessionId(owner: string, sessionKey: string): string {
	// The owner is part of the hash, so two owners with the same sessionKey never share a history.
	return `r-${createHash('sha256').update(JSON.stringify(['bb-agent.run-session', owner, sessionKey])).digest('hex')}`;
}

/** The resolved run settings, in milliseconds. */
export interface ResolvedRunsConfig {
	heartbeatMs: number;
	lostAfterMs: number;
	maxAttempts: number;
}

/**
 * Validate `AgentConfig.runs` and resolve its defaults. Throws InvalidModelConfig for a
 * non-positive interval, or a `lostAfterSeconds` that is not greater than `heartbeatSeconds`
 * (every healthy run would then be reported lost between two heartbeats).
 */
export function resolveRunsConfig(config: Pick<AgentRunsConfig, 'heartbeatSeconds' | 'lostAfterSeconds' | 'maxAttempts'>): ResolvedRunsConfig {
	const heartbeatSeconds = config.heartbeatSeconds ?? DEFAULT_HEARTBEAT_SECONDS;
	const lostAfterSeconds = config.lostAfterSeconds ?? DEFAULT_LOST_AFTER_SECONDS;
	for (const [name, value] of [['heartbeatSeconds', heartbeatSeconds], ['lostAfterSeconds', lostAfterSeconds]] as const) {
		if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
			throw blocksAgentError(AgentErrors.InvalidModelConfig, `runs.${name} must be a positive number of seconds, got ${String(value)}.`);
		}
	}
	if (lostAfterSeconds <= heartbeatSeconds) {
		throw blocksAgentError(AgentErrors.InvalidModelConfig, `runs.lostAfterSeconds (${lostAfterSeconds}) must be greater than runs.heartbeatSeconds (${heartbeatSeconds}), or every run would be reported lost between two heartbeats.`);
	}
	const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
		throw blocksAgentError(AgentErrors.InvalidModelConfig, `runs.maxAttempts must be a positive integer, got ${String(maxAttempts)}.`);
	}
	return { heartbeatMs: heartbeatSeconds * 1000, lostAfterMs: lostAfterSeconds * 1000, maxAttempts };
}

/** Delays between the runner's tries of its final write: doubling from 100 ms, at most 5 s each, 21.3 s in total. */
export const FINAL_WRITE_BACKOFF_MS = [100, 200, 400, 800, 1600, 3200, 5000, 5000, 5000] as const;

/** A copy of `value` without its `undefined` fields, which a stored record must not carry. */
export function withoutUndefined<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
