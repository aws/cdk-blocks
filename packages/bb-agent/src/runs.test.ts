// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Scope, isBlocksError } from '@aws-cdk-blocks/core';
import { z } from 'zod';
import { Agent, AgentErrors } from './index.mock.js';
import { Agent as AwsAgent } from './agent.aws.js';
import type { AgentTurnPayload } from './agent.js';
import { handleInvocation, requestSchema } from './agentcore-invocation.js';
import { DEFAULT_RUN_OWNER, isRunId, RUN_RETENTION_MS, runIdFor, runSessionId } from './runs.js';
import type { AgentConfig, AgentRun } from './types.js';

const canned = { deployed: { provider: 'canned' as const }, local: { provider: 'canned' as const } };
const TIMEOUT = { timeout: 10_000 };
/** Fast heartbeats so cancel and lost detection are observable within a test. */
const fastRuns = { heartbeatSeconds: 0.05, lostAfterSeconds: 5 };

/** A fresh scope per agent: the mock stores persist across test runs under `.cdk-blocks/local/data`. */
function scope(): Scope {
	return new Scope(`runs-${randomUUID().slice(0, 8)}`);
}

function isFinal(run: AgentRun | null): boolean {
	return !!run && ['succeeded', 'failed', 'stopped', 'cancelled'].includes(run.status);
}

/** Poll getRun() until the run is final. */
async function settled(agent: { getRun(id: string): Promise<AgentRun | null> }, runId: string, timeoutMs = 8000): Promise<AgentRun> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const run = await agent.getRun(runId);
		if (run && isFinal(run)) return run;
		if (Date.now() > end) assert.fail(`run ${runId} did not finish: ${JSON.stringify(run)}`);
		await sleep(20);
	}
}

/** An agent whose dispatch goes nowhere, so its runs stay queued (a runtime that never started them). */
class NoDispatchAgent extends Agent {
	dispatched: AgentTurnPayload[] = [];
	protected override async dispatchTurn(payload: AgentTurnPayload): Promise<void> {
		this.dispatched.push(payload);
	}
}

/** Test plumbing: the run store is private. */
type RunStore = { get(key: { runId: string }, options?: unknown): Promise<Record<string, unknown> | null>; put(key: { runId: string }, value: Record<string, unknown>, options?: unknown): Promise<void> };
function runStore(agent: object): RunStore {
	return (agent as unknown as { runs: RunStore }).runs;
}

/** Wait until the stored record of a run is running (polls the store, so getRun() never records it lost). */
async function untilRunning(agent: object, runId: string): Promise<void> {
	const store = runStore(agent);
	for (const end = Date.now() + 8000; (await store.get({ runId }))?.status !== 'running';) {
		assert.ok(Date.now() < end, 'run started');
		await sleep(10);
	}
}

/**
 * Test plumbing: records when each model call and step boundary of the agent's turns starts, by
 * adding hooks to the Strands agent the (private) createStrandsAgent builds.
 */
function watchSteps(agent: object): { modelCalls: number[]; boundaries: number } {
	const seen = { modelCalls: [] as number[], boundaries: 0 };
	type Hookable = { addHook(event: unknown, callback: () => void): void };
	const target = agent as unknown as { createStrandsAgent: (...args: unknown[]) => Promise<Hookable> };
	const original = target.createStrandsAgent.bind(agent);
	target.createStrandsAgent = async (...args: unknown[]) => {
		const strands = await original(...args);
		const { BeforeModelCallEvent, BeforeToolCallEvent, AfterToolCallEvent } = await import('@strands-agents/sdk');
		strands.addHook(BeforeModelCallEvent, () => { seen.modelCalls.push(Date.now()); seen.boundaries++; });
		strands.addHook(BeforeToolCallEvent, () => { seen.boundaries++; });
		strands.addHook(AfterToolCallEvent, () => { seen.boundaries++; });
		return strands;
	};
	return seen;
}

/**
 * Test plumbing: the run options (with the turn's abort signal) each turn of the agent got, by
 * wrapping the (private) runAgent. Index i is the i-th turn started.
 */
function watchRunSignals(agent: object): AbortSignal[] {
	const signals: AbortSignal[] = [];
	const target = agent as unknown as { runAgent: (...args: unknown[]) => Promise<unknown> };
	const original = target.runAgent.bind(agent);
	target.runAgent = (...args: unknown[]) => {
		const run = args[8] as { signal?: AbortSignal } | undefined;
		if (run?.signal) signals.push(run.signal);
		return original(...args);
	};
	return signals;
}

/** A promise with its resolve function, to hold a tool call until the test releases it. */
function gate(): { promise: Promise<void>; release: () => void } {
	let release = (): void => {};
	const promise = new Promise<void>((resolve) => { release = resolve; });
	return { promise, release };
}

describe('headless runs: configuration', () => {
	test('without the runs option, submit/getRun/cancelRun throw InvalidUsage', async () => {
		const agent = new Agent(scope(), 'a', { systemPrompt: 'test', inferenceOnly: true, model: canned });
		for (const call of [() => agent.submit('hi'), () => agent.getRun(runIdFor(DEFAULT_RUN_OWNER)), () => agent.cancelRun(runIdFor(DEFAULT_RUN_OWNER))]) {
			await assert.rejects(call, (err: unknown) => isBlocksError(err, AgentErrors.InvalidUsage) && /runs are not enabled on this agent: set the runs option/.test((err as Error).message));
		}
	});

	test('rejects lostAfterSeconds that is not greater than heartbeatSeconds, and non-positive values', () => {
		const make = (runs: AgentConfig['runs']) => () => new Agent(scope(), 'a', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs });
		assert.throws(make({ heartbeatSeconds: 30, lostAfterSeconds: 30 }), (err: unknown) => isBlocksError(err, AgentErrors.InvalidModelConfig));
		assert.throws(make({ lostAfterSeconds: 10 }), (err: unknown) => isBlocksError(err, AgentErrors.InvalidModelConfig), 'default heartbeat is 30 s');
		assert.throws(make({ heartbeatSeconds: 0 }), (err: unknown) => isBlocksError(err, AgentErrors.InvalidModelConfig));
		assert.throws(make({ heartbeatSeconds: Number.NaN }), (err: unknown) => isBlocksError(err, AgentErrors.InvalidModelConfig));
		assert.doesNotThrow(make({}));
	});
});

describe('headless runs: submit validation', () => {
	const agent = new Agent(scope(), 'v', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: {} });
	const invalidUsage = (err: unknown) => isBlocksError(err, AgentErrors.InvalidUsage);

	test('rejects an input over 64 KiB', async () => {
		await assert.rejects(agent.submit('x'.repeat(64 * 1024 + 1)), invalidUsage);
	});

	test('rejects out-of-range options', async () => {
		await assert.rejects(agent.submit('hi', { timeoutMinutes: 0 }), invalidUsage);
		await assert.rejects(agent.submit('hi', { timeoutMinutes: 481 }), invalidUsage);
		await assert.rejects(agent.submit('hi', { timeoutMinutes: 1.5 }), invalidUsage);
		await assert.rejects(agent.submit('hi', { idempotencyKey: '' }), invalidUsage);
		await assert.rejects(agent.submit('hi', { sessionKey: 'k'.repeat(513) }), invalidUsage);
	});

	test('rejects a context that is not JSON-serializable or over 64 KiB', async () => {
		await assert.rejects(agent.submit('hi', { context: { n: 1n } }), invalidUsage);
		await assert.rejects(agent.submit('hi', { context: { big: 'x'.repeat(64 * 1024) } }), invalidUsage);
	});

	test('validates the context against toolContextSchema', async () => {
		const typed = new Agent(scope(), 't', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: {}, toolContextSchema: z.object({ tenant: z.string() }) });
		await assert.rejects(typed.submit('hi'), (err: unknown) => isBlocksError(err, AgentErrors.InvalidModelConfig));
	});

	test('getRun returns null and cancelRun throws for a malformed run id, without a lookup', async () => {
		assert.strictEqual(await agent.getRun('not-a-run'), null);
		assert.strictEqual(await agent.getRun(runIdFor(DEFAULT_RUN_OWNER)), null, 'a well-formed id with no record');
		await assert.rejects(agent.cancelRun('../x'), invalidUsage);
		assert.strictEqual(await agent.cancelRun(runIdFor(DEFAULT_RUN_OWNER)), null);
	});
});

describe('headless runs: lifecycle', () => {
	test('a run succeeds with its text and usage, and publishes nothing to Realtime', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'ok', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const rt = (agent as unknown as { rt: { publish: (...args: unknown[]) => Promise<void> } }).rt;
		let published = 0;
		const original = rt.publish.bind(rt);
		rt.publish = async (...args: unknown[]) => { published++; return original(...args); };
		const { runId, created } = await agent.submit('what is the weather', { context: { tenant: 'a' } });
		assert.ok(created);
		assert.ok(isRunId(runId));
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		assert.match(run.text ?? '', /22°C/);
		assert.deepStrictEqual(run.context, { tenant: 'a' });
		assert.strictEqual(run.input, 'what is the weather');
		assert.strictEqual(run.attempt, 1);
		assert.ok(run.usage, 'usage recorded');
		assert.ok(run.startedAt && run.endedAt && run.endedAt >= run.startedAt);
		assert.strictEqual(run.cancelRequested, false);
		assert.ok(!('resultRef' in run), 'the storage key is not part of the public view');
		assert.strictEqual(published, 0);
	});

	test('the same idempotencyKey returns the same run and starts it once', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'idem', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const key = `order-${randomUUID()}`;
		const first = await agent.submit('hi', { idempotencyKey: key, context: { a: 1, b: [1, 2] } });
		// Same payload, other key order: the hash is over canonical JSON.
		const second = await agent.submit('hi', { idempotencyKey: key, context: { b: [1, 2], a: 1 } });
		assert.deepStrictEqual(second, { runId: first.runId, created: false });
		assert.strictEqual(first.runId, runIdFor(DEFAULT_RUN_OWNER, key));
		assert.strictEqual(agent.dispatched.length, 1);
		assert.strictEqual((await agent.getRun(first.runId))?.input, 'hi');
	});

	test('a duplicate delivery of a dispatched run does nothing, even when deliveries start in the same tick', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'dup', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		let turns = 0;
		const target = agent as unknown as { runAgent: (...args: unknown[]) => Promise<unknown> };
		const original = target.runAgent.bind(agent);
		target.runAgent = (...args: unknown[]) => { turns++; return original(...args); };
		const { runId } = await agent.submit('hi');
		const payload = agent.dispatched[0];
		await Promise.all(Array.from({ length: 5 }, () => agent.invokeTurn(payload)));
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'succeeded');
		const startedAt = run.startedAt;
		await agent.invokeTurn(payload);
		assert.strictEqual((await agent.getRun(runId))?.startedAt, startedAt, 'a finished run is not run again');
		assert.strictEqual(turns, 1, 'the model and tools ran exactly once');
	});

	test('outputSchema: the run returns the structured value', TIMEOUT, async () => {
		const schema = z.object({ city: z.string(), celsius: z.number() });
		const agent = new Agent(scope(), 'so', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { ...fastRuns, outputSchema: schema } });
		const { runId } = await agent.submit('what is the weather in Berlin');
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		assert.ok(schema.safeParse(run.output).success, `output matches the schema: ${JSON.stringify(run.output)}`);
	});

	test('outputSchema types the output of getRun, waitForRun and cancelRun', TIMEOUT, async () => {
		const schema = z.object({ city: z.string(), celsius: z.number() });
		const agent = new Agent(scope(), 'ot', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { ...fastRuns, outputSchema: schema } });
		const { runId } = await agent.submit('what is the weather in Berlin');
		const run = await agent.waitForRun(runId, { timeoutSeconds: 8, pollIntervalSeconds: 0.02 });
		assert.ok(run);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		// Compiles without a cast: `output` has the schema's type.
		const output: z.infer<typeof schema> | undefined = run.output;
		assert.strictEqual(typeof output?.city, 'string');
		assert.strictEqual(typeof output?.celsius, 'number');
		const read: z.infer<typeof schema> | undefined = (await agent.getRun(runId))?.output;
		assert.deepStrictEqual(read, output);
		const afterCancel: z.infer<typeof schema> | undefined = (await agent.cancelRun(runId))?.output;
		assert.deepStrictEqual(afterCancel, output);
		assert.strictEqual(run.outputInvalid, undefined);
	});

	test('a stored output that no longer matches outputSchema is flagged, not returned', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'oi', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { ...fastRuns, outputSchema: z.object({ city: z.string(), celsius: z.number() }) } });
		const { runId } = await agent.submit('what is the weather in Berlin');
		assert.strictEqual((await agent.waitForRun(runId, { timeoutSeconds: 8, pollIntervalSeconds: 0.02 }))?.status, 'succeeded');
		// A later deploy changed the schema (test plumbing: the config is private).
		const config = (agent as unknown as { config: { runs: { outputSchema: z.ZodType } } }).config;
		config.runs.outputSchema = z.object({ city: z.string(), fahrenheit: z.number() });
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'succeeded');
		assert.strictEqual(run?.output, undefined);
		assert.strictEqual(run?.outputInvalid, true);
		assert.ok(run?.text !== undefined, 'the text stays readable');
	});

	test('waitForRun returns the run once final, null for an unknown run, and the current run at its timeout', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'wf', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const { runId } = await agent.submit('hello');
		const done = await agent.waitForRun(runId, { pollIntervalSeconds: 0.02 });
		assert.strictEqual(done?.status, 'succeeded', JSON.stringify(done));
		assert.ok(done?.text);
		assert.strictEqual(await agent.waitForRun(runIdFor(DEFAULT_RUN_OWNER, `none-${randomUUID()}`), { timeoutSeconds: 1 }), null);
		assert.strictEqual(await agent.waitForRun('not-a-run-id', { timeoutSeconds: 1 }), null);

		// A run nothing starts stays queued: the wait returns it as it is once the timeout passes.
		const idle = new NoDispatchAgent(scope(), 'wq', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const queued = await idle.submit('hi');
		const started = Date.now();
		const waited = await idle.waitForRun(queued.runId, { timeoutSeconds: 0.3, pollIntervalSeconds: 0.05 });
		const elapsed = Date.now() - started;
		assert.strictEqual(waited?.status, 'queued');
		assert.ok(elapsed >= 280 && elapsed < 2000, `returned at its timeout (${elapsed} ms)`);
	});

	test('waitForRun returns a run that died as lost', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'wl', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2 } });
		const { runId } = await agent.submit('hi');
		const run = await agent.waitForRun(runId, { timeoutSeconds: 5, pollIntervalSeconds: 0.05 });
		assert.strictEqual(run?.status, 'failed');
		assert.strictEqual(run?.cause, 'lost');
	});

	test('waitForRun rejects bad options, and throws without runs', async () => {
		const agent = new NoDispatchAgent(scope(), 'wv', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const { runId } = await agent.submit('hi');
		for (const options of [{ timeoutSeconds: 0 }, { timeoutSeconds: -1 }, { timeoutSeconds: Number.NaN }, { timeoutSeconds: 480 * 60 + 1 }, { pollIntervalSeconds: 0 }, { pollIntervalSeconds: Number.POSITIVE_INFINITY }]) {
			await assert.rejects(agent.waitForRun(runId, options), (e: unknown) => isBlocksError(e, AgentErrors.InvalidUsage), JSON.stringify(options));
		}
		const plain = new Agent(scope(), 'wn', { systemPrompt: 'test', inferenceOnly: true, model: canned });
		await assert.rejects(plain.waitForRun(runId), (e: unknown) => isBlocksError(e, AgentErrors.InvalidUsage));
	});

	test('cancelRun stops a running run after the tool call in progress', TIMEOUT, async () => {
		let toolRan = false;
		const agent = new Agent(scope(), 'cx', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns,
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { await sleep(400); toolRan = true; return 'ok'; } }),
			}),
		});
		const { runId } = await agent.submit('please call slow');
		for (let i = 0; (await agent.getRun(runId))?.status !== 'running'; i++) {
			assert.ok(i < 200, 'run started');
			await sleep(10);
		}
		const requested = await agent.cancelRun(runId);
		assert.strictEqual(requested?.cancelRequested, true);
		assert.strictEqual(requested?.status, 'running', 'a running run stops on its own, between steps');
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'cancelled', JSON.stringify(run));
		assert.strictEqual(run.cause, 'cancelled');
		assert.ok(toolRan, 'the tool call in progress finished first');
		assert.strictEqual(run.text, undefined, 'no result');
	});

	test('a cancel in the same process ends a run with a slow tool soon after the tool, with no further step', TIMEOUT, async () => {
		let toolDoneAt = 0;
		// Heartbeats far apart: the cancel must not depend on them.
		const agent = new Agent(scope(), 'cs', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60 },
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { await sleep(3000); toolDoneAt = Date.now(); return 'ok'; } }),
			}),
		});
		const steps = watchSteps(agent);
		const { runId } = await agent.submit('please call slow');
		await untilRunning(agent, runId);
		await sleep(1000);
		const cancelledAt = Date.now();
		await agent.cancelRun(runId);
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'cancelled', JSON.stringify(run));
		assert.ok(toolDoneAt > 0, 'the tool call in progress finished');
		assert.ok((run.endedAt ?? 0) - cancelledAt < 2500, `ended ${(run.endedAt ?? 0) - cancelledAt} ms after the cancel`);
		assert.deepStrictEqual(steps.modelCalls.filter((t) => t >= toolDoneAt), [], 'no model call after the cancelled tool call');
		assert.strictEqual(run.heartbeatAt, run.startedAt, 'no heartbeat was needed');
	});

	test('a cancel from another process is seen at the next step boundary, not only on a heartbeat', TIMEOUT, async () => {
		let toolDoneAt = 0;
		const agent = new Agent(scope(), 'cp', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60 },
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { await sleep(1200); toolDoneAt = Date.now(); return 'ok'; } }),
			}),
		});
		const steps = watchSteps(agent);
		const { runId } = await agent.submit('please call slow');
		await untilRunning(agent, runId);
		await sleep(200);
		// What cancelRun() in another process does: set the flag in the record, with no local abort.
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		await store.put({ runId }, { ...record, cancelRequested: true });
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'cancelled', JSON.stringify(run));
		assert.strictEqual(run.cause, 'cancelled');
		assert.ok(toolDoneAt > 0);
		assert.deepStrictEqual(steps.modelCalls.filter((t) => t >= toolDoneAt), [], 'no model call after the tool call');
	});

	test('the step-boundary cancel check reads the run record at most once a second', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'ct', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60 },
			tools: (tool) => ({
				lookup: tool({ description: 'lookup', parameters: z.object({}), handler: async () => 'x' }),
				fetch: tool({ description: 'fetch', parameters: z.object({}), handler: async () => { await sleep(300); return 'y'; } }),
			}),
		});
		const steps = watchSteps(agent);
		// Warm up (module imports), so the measured turn's steps are close together.
		await agent.submit('hi');
		await agent.invokeTurn(agent.dispatched[0]);
		const { runId } = await agent.submit('please lookup and fetch');
		const store = runStore(agent);
		const get = store.get.bind(store);
		let reads = 0;
		store.get = async (key, options) => { reads++; return get(key, options); };
		const boundariesBefore = steps.boundaries;
		const start = Date.now();
		await agent.invokeTurn(agent.dispatched[1]);
		const elapsed = Date.now() - start;
		// One read for the claim and one for the final write; the rest are cancel checks.
		const checks = reads - 2;
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'succeeded', JSON.stringify(run));
		const boundaries = steps.boundaries - boundariesBefore;
		assert.ok(boundaries >= 6, `the turn had ${boundaries} step boundaries`);
		assert.ok(checks <= Math.floor(elapsed / 1000), `${checks} cancel checks in ${elapsed} ms`);
	});

	test('a cancel check whose read throws once leaves the run succeeded', TIMEOUT, async () => {
		let armed = false;
		// Heartbeats far apart, so the read after the tool call is the step-boundary cancel check:
		// the tool takes over a second, past the check's throttle.
		const agent = new Agent(scope(), 'cg', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60 },
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { await sleep(1200); armed = true; return 'ok'; } }),
			}),
		});
		const warnings: string[] = [];
		const log = (agent as unknown as { log: { warn: (message: string, ...rest: unknown[]) => void } }).log;
		const warn = log.warn.bind(log);
		log.warn = (message: string, ...rest: unknown[]) => { warnings.push(message); warn(message, ...rest); };
		const store = runStore(agent);
		const get = store.get.bind(store);
		let thrown = 0;
		store.get = async (key, options) => {
			if (armed && thrown === 0) {
				thrown++;
				throw new Error('throttled');
			}
			return get(key, options);
		};
		const { runId } = await agent.submit('please call slow');
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		assert.strictEqual(thrown, 1);
		assert.ok(warnings.includes('Run cancel check failed'), `the failed check was logged: ${JSON.stringify(warnings)}`);
	});

	test('a tool call not yet started when the cancel is seen is skipped, and its handler never runs', TIMEOUT, async () => {
		let secondRan = false;
		let writeCancel = async (): Promise<void> => {};
		const agent = new NoDispatchAgent(scope(), 'sk2', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60 },
			tools: (tool) => ({
				// Writes the cancel the way cancelRun() in another process does: in the record only.
				alpha: tool({ description: 'alpha', parameters: z.object({}), handler: async () => { await writeCancel(); return 'a'; } }),
				beta: tool({ description: 'beta', parameters: z.object({}), handler: async () => { secondRan = true; return 'b'; } }),
			}),
		});
		// Test plumbing: run the tool calls one after another, and record the result of the second.
		// The hook before the second call waits out the cancel check's one-second throttle, so the
		// runner's own BeforeToolCallEvent check (added after this one) reads the record and sees the
		// cancel there, not earlier.
		let betaResult = '';
		type Hookable = { toolExecutor: unknown; addHook(event: unknown, callback: (event: never) => unknown): void };
		const target = agent as unknown as { createStrandsAgent: (...args: unknown[]) => Promise<Hookable> };
		const original = target.createStrandsAgent.bind(agent);
		target.createStrandsAgent = async (...args: unknown[]) => {
			const strands = await original(...args);
			strands.toolExecutor = 'sequential';
			const { BeforeToolCallEvent, AfterToolCallEvent } = await import('@strands-agents/sdk');
			strands.addHook(BeforeToolCallEvent, async (event: { toolUse: { name: string } }) => {
				if (event.toolUse.name === 'beta') await sleep(1100);
			});
			strands.addHook(AfterToolCallEvent, (event: { toolUse: { name: string }; result: { content: Array<{ text?: string }> } }) => {
				if (event.toolUse.name === 'beta') betaResult = event.result.content.map((block) => block.text ?? '').join('');
			});
			return strands;
		};
		// Warm up (module imports), so the measured turn reaches the first tool call within the throttle.
		await agent.submit('hi');
		await agent.invokeTurn(agent.dispatched[0]);
		const { runId } = await agent.submit('please call alpha and beta');
		const store = runStore(agent);
		writeCancel = async () => {
			const record = await store.get({ runId });
			assert.ok(record);
			await store.put({ runId }, { ...record, cancelRequested: true });
		};
		await agent.invokeTurn(agent.dispatched[1]);
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'cancelled', JSON.stringify(run));
		assert.strictEqual(secondRan, false, 'the second tool call was skipped');
		assert.strictEqual(betaResult, 'Run cancelled', 'skipped through event.cancel, with the abort cause as its reason');
	});

	test('a cancel after the run finished leaves it succeeded', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'ca', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const { runId } = await agent.submit('what is the weather');
		assert.strictEqual((await settled(agent, runId)).status, 'succeeded');
		const after = await agent.cancelRun(runId);
		assert.strictEqual(after?.status, 'succeeded');
		assert.strictEqual(after?.cancelRequested, false, 'a final run is not changed');
		assert.match(after?.text ?? '', /22°C/);
	});

	test('cancelRun cancels a queued run at once, and it never starts', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'cq', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const { runId } = await agent.submit('hi');
		const run = await agent.cancelRun(runId);
		assert.strictEqual(run?.status, 'cancelled');
		await agent.invokeTurn(agent.dispatched[0]);
		assert.strictEqual((await agent.getRun(runId))?.status, 'cancelled');
		assert.strictEqual((await agent.cancelRun(runId))?.status, 'cancelled', 'cancelling a final run changes nothing');
	});

	test('getRun reports a run that never started as lost', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'lq', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2 } });
		const { runId } = await agent.submit('hi');
		assert.strictEqual((await agent.getRun(runId))?.status, 'queued');
		await sleep(250);
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'failed');
		assert.strictEqual(run?.cause, 'lost');
		assert.strictEqual(run?.retryable, true);
		// Recorded, not only reported: a late delivery of the dispatch no longer starts it.
		await agent.invokeTurn(agent.dispatched[0]);
		assert.strictEqual((await agent.getRun(runId))?.cause, 'lost');
	});

	test('getRun reports a running run without heartbeats as lost', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'lr', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2 } });
		const { runId } = await agent.submit('hi');
		// A runtime that claimed the run and then died.
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		const now = Date.now();
		await store.put({ runId }, { ...record, status: 'running', startedAt: now, heartbeatAt: now });
		assert.strictEqual((await agent.getRun(runId))?.status, 'running');
		await sleep(250);
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'failed');
		assert.strictEqual(run?.cause, 'lost');
	});

	test('getRun stops a run past its deadline', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'to', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const { runId } = await agent.submit('hi', { timeoutMinutes: 1 });
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record && typeof record.deadlineAt === 'number' && typeof record.createdAt === 'number');
		assert.strictEqual(record.deadlineAt - record.createdAt, 60_000);
		await store.put({ runId }, { ...record, deadlineAt: Date.now() - 1 });
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'stopped');
		assert.strictEqual(run?.cause, 'timeout');
	});

	test('a dispatch failure rejects submit and records the run as failed', TIMEOUT, async () => {
		class FailingDispatchAgent extends Agent {
			protected override async dispatchTurn(): Promise<void> {
				throw new Error('AgentCore said no: arn:aws:iam::123456789012:role/secret');
			}
		}
		const agent = new FailingDispatchAgent(scope(), 'df', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const key = randomUUID();
		await assert.rejects(agent.submit('hi', { idempotencyKey: key }), /AgentCore said no/);
		const run = await agent.getRun(runIdFor(DEFAULT_RUN_OWNER, key));
		assert.strictEqual(run?.status, 'failed');
		assert.strictEqual(run?.cause, 'dispatch');
		assert.strictEqual(run?.retryable, true);
		assert.strictEqual(run?.error, 'Internal error', 'an unbranded error message is not exposed');
	});

	test('a tool that asks for approval fails the run with cause interrupt', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'ap', {
			systemPrompt: 'test', model: canned, runs: fastRuns,
			tools: (tool) => ({ refund: tool({ description: 'refund', parameters: z.object({}), needsApproval: true, handler: async () => 'done' }) }),
		});
		const { runId } = await agent.submit('please refund');
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'failed', JSON.stringify(run));
		assert.strictEqual(run.cause, 'interrupt');
	});

	test('a cap stops the run with cause budget', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'cap', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns, maxLlmCalls: 1,
			tools: (tool) => ({ lookup: tool({ description: 'lookup', parameters: z.object({}), handler: async () => 'x' }) }),
		});
		const { runId } = await agent.submit('please lookup');
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'stopped', JSON.stringify(run));
		assert.strictEqual(run.cause, 'budget');
		assert.strictEqual(run.retryable, false);
		assert.match(run.error ?? '', /maxLlmCalls/);
	});

	test('runs with a sessionKey share one session', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'sk', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		// Test plumbing: the session bucket is private; read the snapshot the runs saved to it.
		type Bucket = { scan(options: { prefix: string }): AsyncIterable<{ path: string }>; get(path: string): Promise<{ body: Buffer } | null> };
		const bucket = (agent as unknown as { sessionBucket: Bucket }).sessionBucket;
		const sessionKey = `s-${randomUUID()}`;
		const first = await settled(agent, (await agent.submit('hello', { sessionKey })).runId);
		const second = await settled(agent, (await agent.submit('help', { sessionKey })).runId);
		assert.strictEqual(first.status, 'succeeded');
		assert.strictEqual(second.status, 'succeeded');
		let latest: string | undefined;
		for await (const file of bucket.scan({ prefix: `${runSessionId(DEFAULT_RUN_OWNER, sessionKey)}/` })) {
			if (file.path.endsWith('/snapshot_latest.json')) latest = file.path;
		}
		assert.ok(latest, 'the session was saved under the sessionKey');
		const saved = await bucket.get(latest);
		const messages = (JSON.parse(saved?.body.toString() ?? '{}') as { data?: { messages?: unknown[] } }).data?.messages;
		assert.strictEqual(messages?.length, 4, 'both runs are in the history');
	});
});

describe('headless runs: owners', () => {
	const invalidUsage = (err: unknown) => isBlocksError(err, AgentErrors.InvalidUsage);

	test('the same idempotencyKey under two owners gives two runs', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'own', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const key = `order-${randomUUID()}`;
		const a = await agent.submit('hi', { idempotencyKey: key, owner: 'tenant-a' });
		const b = await agent.submit('hi', { idempotencyKey: key, owner: 'tenant-b' });
		const none = await agent.submit('hi', { idempotencyKey: key });
		assert.ok(a.created && b.created && none.created);
		assert.strictEqual(new Set([a.runId, b.runId, none.runId]).size, 3);
		assert.strictEqual(a.runId, runIdFor('tenant-a', key));
		assert.strictEqual((await agent.getRun(a.runId))?.owner, 'tenant-a');
		assert.ok(!('owner' in ((await agent.getRun(none.runId)) ?? {})), 'no owner on a run submitted without one');
		assert.notStrictEqual(runSessionId('tenant-a', 's'), runSessionId('tenant-b', 's'), 'session keys are scoped too');
	});

	test('a repeat with the same key and a different payload throws InvalidUsage', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'pay', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const key = `order-${randomUUID()}`;
		await agent.submit('hi', { idempotencyKey: key, owner: 'tenant-a', context: { n: 1 } });
		await assert.rejects(agent.submit('something else', { idempotencyKey: key, owner: 'tenant-a', context: { n: 1 } }), invalidUsage);
		await assert.rejects(agent.submit('hi', { idempotencyKey: key, owner: 'tenant-a', context: { n: 2 } }), invalidUsage);
		assert.strictEqual(agent.dispatched.length, 1);
	});

	test('rejects a malformed or reserved owner', async () => {
		const agent = new NoDispatchAgent(scope(), 'ro', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		await assert.rejects(agent.submit('hi', { owner: '' }), invalidUsage);
		await assert.rejects(agent.submit('hi', { owner: DEFAULT_RUN_OWNER }), invalidUsage);
		await assert.rejects(agent.listRuns({ owner: 'bb-agent.x' }), invalidUsage);
	});
});

describe('headless runs: retries and races', () => {
	test('a resubmit of a lost run starts its next attempt, up to maxAttempts', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'rt', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2, maxAttempts: 2 } });
		const key = `job-${randomUUID()}`;
		const first = await agent.submit('hi', { idempotencyKey: key });
		await sleep(250);
		const lost = await agent.getRun(first.runId);
		assert.strictEqual(lost?.cause, 'lost');
		assert.strictEqual(lost?.retryable, true);

		const again = await agent.submit('hi', { idempotencyKey: key });
		assert.deepStrictEqual(again, { runId: first.runId, created: true });
		const queued = await agent.getRun(first.runId);
		assert.strictEqual(queued?.status, 'queued', 'a fresh attempt is not reported lost at once');
		assert.strictEqual(queued?.attempt, 2);
		assert.strictEqual(queued?.cause, undefined, 'the previous outcome is cleared');
		assert.deepStrictEqual(agent.dispatched.map((p) => p.run?.attempt), [1, 2]);

		// A late delivery of attempt 1 does nothing; attempt 2 runs.
		await agent.invokeTurn(agent.dispatched[0]);
		assert.strictEqual((await agent.getRun(first.runId))?.status, 'queued');
		void agent.invokeTurn(agent.dispatched[1]);
		const done = await settled(agent, first.runId);
		assert.strictEqual(done.status, 'succeeded', JSON.stringify(done));
		assert.strictEqual(done.attempt, 2);
		assert.ok(done.text);
		assert.deepStrictEqual(await agent.submit('hi', { idempotencyKey: key }), { runId: first.runId, created: false }, 'a succeeded run is not retried');
	});

	test('the last attempt is not retryable', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'rx', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2, maxAttempts: 1 } });
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('hi', { idempotencyKey: key });
		await sleep(250);
		const lost = await agent.getRun(runId);
		assert.strictEqual(lost?.cause, 'lost');
		assert.strictEqual(lost?.retryable, false);
		assert.deepStrictEqual(await agent.submit('hi', { idempotencyKey: key }), { runId, created: false });
		assert.strictEqual(agent.dispatched.length, 1);
	});

	test('a cancelled run whose runtime died ends cancelled, and a resubmit does not start it again', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'cl', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2, maxAttempts: 3 } });
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('hi', { idempotencyKey: key });
		// A runtime that claimed the run and then died.
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		const now = Date.now();
		await store.put({ runId }, { ...record, status: 'running', claimId: 'dead', startedAt: now, heartbeatAt: now });
		assert.strictEqual((await agent.cancelRun(runId))?.cancelRequested, true);
		await sleep(250);
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'cancelled', JSON.stringify(run));
		assert.strictEqual(run?.cause, 'cancelled');
		assert.strictEqual(run?.retryable, false);
		assert.deepStrictEqual(await agent.submit('hi', { idempotencyKey: key }), { runId, created: false });
		assert.strictEqual(agent.dispatched.length, 1, 'the cancelled run is not dispatched again');
	});

	test('a resubmit does not re-queue a lost run that has a cancel requested', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'cq', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2, maxAttempts: 3 } });
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('hi', { idempotencyKey: key });
		// A record written before cancelled-on-lost existed: lost, retryable, and cancel requested.
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		await store.put({ runId }, { ...record, status: 'failed', cause: 'lost', retryable: true, cancelRequested: true, endedAt: Date.now() });
		assert.deepStrictEqual(await agent.submit('hi', { idempotencyKey: key }), { runId, created: false });
		assert.strictEqual(agent.dispatched.length, 1);
	});

	test('every retried attempt gets the same timeoutMinutes', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'tm', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.2, maxAttempts: 3 } });
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('hi', { idempotencyKey: key, timeoutMinutes: 1 });
		const store = runStore(agent);
		for (const attempt of [2, 3]) {
			await sleep(250);
			assert.strictEqual((await agent.getRun(runId))?.cause, 'lost');
			assert.deepStrictEqual(await agent.submit('hi', { idempotencyKey: key, timeoutMinutes: 1 }), { runId, created: true });
			const record = await store.get({ runId });
			assert.ok(record && typeof record.deadlineAt === 'number' && typeof record.queuedAt === 'number');
			assert.strictEqual(record.attempt, attempt);
			assert.strictEqual(record.deadlineAt - record.queuedAt, 60_000, `attempt ${attempt} keeps a 1-minute timeout`);
		}
	});

	test('the same idempotencyKey after the run expired, before the item is deleted, starts a new run', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'ex', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('old', { idempotencyKey: key });
		// Past its retention, but still stored: what DynamoDB holds until its TTL sweep deletes it.
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		const createdAt = Date.now() - RUN_RETENTION_MS - 60_000;
		await store.put({ runId }, { ...record, status: 'succeeded', createdAt, queuedAt: createdAt, endedAt: createdAt }, { expiresAt: new Date(createdAt + RUN_RETENTION_MS) });
		assert.strictEqual(await agent.getRun(runId), null);

		assert.deepStrictEqual(await agent.submit('new', { idempotencyKey: key }), { runId, created: true });
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'queued', JSON.stringify(run));
		assert.strictEqual(run?.attempt, 1);
		assert.strictEqual(run?.input, 'new');
		assert.strictEqual(agent.dispatched.length, 2);
		assert.deepStrictEqual(await agent.submit('new', { idempotencyKey: key }), { runId, created: false }, 'the new run is now the answer');
	});

	test('a stale turn of attempt 1 neither aborts nor unregisters attempt 2', TIMEOUT, async () => {
		const gates = [gate(), gate()];
		let calls = 0;
		// Heartbeats far apart: attempt 1 does not notice on its own that it was recorded lost.
		const agent = new NoDispatchAgent(scope(), 'st', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60, maxAttempts: 2 },
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { await gates[calls++]?.promise; return 'ok'; } }),
			}),
		});
		const signals = watchRunSignals(agent);
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('please call slow', { idempotencyKey: key });
		const first = agent.invokeTurn(agent.dispatched[0]);
		for (const end = Date.now() + 8000; calls < 1;) {
			assert.ok(Date.now() < end, 'attempt 1 reached its tool call');
			await sleep(10);
		}
		// What getRun() writes for a run whose runner stopped heartbeating, while attempt 1 is still in its tool call.
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		await store.put({ runId }, { ...record, status: 'failed', cause: 'lost', retryable: true, endedAt: Date.now() });
		assert.deepStrictEqual(await agent.submit('please call slow', { idempotencyKey: key }), { runId, created: true });

		// Attempt 2 runs in this process too; attempt 1 then finishes its tool call and ends.
		const second = agent.invokeTurn(agent.dispatched[1]);
		for (const end = Date.now() + 8000; calls < 2;) {
			assert.ok(Date.now() < end, 'attempt 2 reached its tool call');
			await sleep(10);
		}
		gates[0].release();
		await first;
		assert.strictEqual(signals.length, 2);
		assert.strictEqual(signals[1].aborted, false, 'attempt 1 ending did not abort attempt 2');

		// Attempt 2 is still registered: a cancel aborts its turn at once, not at its next read.
		const requested = await agent.cancelRun(runId);
		assert.strictEqual(requested?.attempt, 2);
		assert.strictEqual(signals[1].aborted, true, 'the cancel reached attempt 2 directly');
		gates[1].release();
		await second;
		const run = await agent.getRun(runId);
		assert.strictEqual(run?.status, 'cancelled', JSON.stringify(run));
		assert.strictEqual(run?.attempt, 2);
	});

	test('a cancel of attempt 2 under another claim does not abort attempt 1 through its stale entry', TIMEOUT, async () => {
		const held = gate();
		let started = false;
		const agent = new NoDispatchAgent(scope(), 'se', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 30, lostAfterSeconds: 60, maxAttempts: 2 },
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { started = true; await held.promise; return 'ok'; } }),
			}),
		});
		const signals = watchRunSignals(agent);
		const key = `job-${randomUUID()}`;
		const { runId } = await agent.submit('please call slow', { idempotencyKey: key });
		const first = agent.invokeTurn(agent.dispatched[0]);
		for (const end = Date.now() + 8000; !started;) {
			assert.ok(Date.now() < end, 'attempt 1 reached its tool call');
			await sleep(10);
		}
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record);
		await store.put({ runId }, { ...record, status: 'failed', cause: 'lost', retryable: true, endedAt: Date.now() });
		assert.deepStrictEqual(await agent.submit('please call slow', { idempotencyKey: key }), { runId, created: true });
		// Attempt 2 claimed by a runner in another process: this process holds only attempt 1's entry.
		const queued = await store.get({ runId });
		assert.ok(queued);
		const now = Date.now();
		await store.put({ runId }, { ...queued, status: 'running', claimId: randomUUID(), startedAt: now, heartbeatAt: now });

		const requested = await agent.cancelRun(runId);
		assert.strictEqual(requested?.status, 'running');
		assert.strictEqual(requested?.cancelRequested, true);
		assert.strictEqual(signals[0].aborted, false, 'attempt 1 was not aborted as if it were attempt 2');
		held.release();
		await first;
		const stored = await store.get({ runId });
		assert.strictEqual(stored?.status, 'running', 'attempt 1 did not write over attempt 2');
		assert.strictEqual(stored?.attempt, 2);
	});

	test('a cancel during a long tool call keeps the run heartbeating, and it ends cancelled', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'cl', {
			systemPrompt: 'test', inferenceOnly: true, model: canned, runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.3 },
			tools: (tool) => ({
				slow: tool({ description: 'slow', parameters: z.object({}), handler: async () => { await sleep(1200); return 'ok'; } }),
			}),
		});
		const { runId } = await agent.submit('please call slow');
		// Polls the store, not getRun(): a slow first start (cold imports) would otherwise be recorded
		// lost by getRun() before the runner claims the run.
		const store = runStore(agent);
		for (const end = Date.now() + 8000; (await store.get({ runId }))?.status !== 'running';) {
			assert.ok(Date.now() < end, 'run started');
			await sleep(10);
		}
		await sleep(100);
		await agent.cancelRun(runId);
		// settled() calls getRun() every 20 ms, which records the run lost if heartbeats stop for 300 ms.
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'cancelled', JSON.stringify(run));
		assert.strictEqual(run.cause, 'cancelled');
	});

	test('a cancel that lands during the final write does not lose the outcome', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'fw', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const store = runStore(agent);
		const put = store.put.bind(store);
		let finalPuts = 0;
		let runIdOf = '';
		store.put = async (key, value, options) => {
			if (value.status === 'succeeded' && finalPuts++ === 0) {
				// Between the runner's read and its conditional write: cancelRun() writes first.
				await agent.cancelRun(runIdOf);
			}
			return put(key, value, options);
		};
		const { runId } = await agent.submit('what is the weather');
		runIdOf = runId;
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		assert.strictEqual(run.cancelRequested, true, 'the cancel was recorded first');
		assert.match(run.text ?? '', /22°C/);
		assert.ok(finalPuts >= 2, 'the losing final write was retried');
	});

	test('the final write is retried after a storage error', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'fe', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const store = runStore(agent);
		const put = store.put.bind(store);
		let failures = 0;
		store.put = async (key, value, options) => {
			if (value.status === 'succeeded' && failures < 2) {
				failures++;
				throw new Error('throttled');
			}
			return put(key, value, options);
		};
		const { runId } = await agent.submit('what is the weather');
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		assert.strictEqual(failures, 2);
	});

	test('corrupt stored data throws RunDataCorrupt, and a missing result is flagged', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'cd', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const { runId } = await agent.submit('what is the weather');
		await settled(agent, runId);
		type Bucket = { delete(path: string): Promise<void> };
		const bucket = (agent as unknown as { sessionBucket: Bucket }).sessionBucket;
		const store = runStore(agent);
		const record = await store.get({ runId });
		assert.ok(record && typeof record.resultRef === 'string');
		await bucket.delete(record.resultRef);
		const missing = await agent.getRun(runId);
		assert.strictEqual(missing?.status, 'succeeded');
		assert.strictEqual(missing?.resultMissing, true);
		assert.strictEqual(missing?.text, undefined);
		await store.put({ runId }, { ...record, context: '{not json' });
		await assert.rejects(agent.getRun(runId), (err: unknown) => isBlocksError(err, AgentErrors.RunDataCorrupt));
	});
});

describe('headless runs: checkOutput', () => {
	const outcome = z.object({ status: z.enum(['done', 'failed']), summary: z.string() });

	test('a { failed } verdict ends the run failed with cause output, and keeps the output', TIMEOUT, async () => {
		const calls: Array<{ summary: string; runId: string; attempt: number; context: unknown }> = [];
		const agent = new Agent(scope(), 'co', {
			systemPrompt: 'test', inferenceOnly: true, model: canned,
			runs: {
				...fastRuns,
				outputSchema: outcome,
				// `output` is typed from outputSchema: no cast needed to read `summary`.
				checkOutput: (output, run) => {
					calls.push({ summary: output.summary, ...run });
					return { failed: `GitHub rejected the review: ${'x'.repeat(600)}` };
				},
			},
		});
		const { runId } = await agent.submit('what is the weather', { context: { tenant: 'a' } });
		const run = await settled(agent, runId);
		assert.strictEqual(run.status, 'failed', JSON.stringify(run));
		assert.strictEqual(run.cause, 'output');
		assert.strictEqual(run.retryable, false);
		assert.strictEqual(run.error?.length, 500, 'the message is cut to 500 characters');
		assert.match(run.error ?? '', /^GitHub rejected the review: x+…$/);
		assert.ok(outcome.safeParse(run.output).success, `the rejected output is returned: ${JSON.stringify(run.output)}`);
		assert.ok(run.text !== undefined, 'the text is returned');
		assert.ok(run.usage);
		assert.deepStrictEqual(calls.map(({ runId: id, attempt, context }) => ({ id, attempt, context })), [{ id: runId, attempt: 1, context: { tenant: 'a' } }]);
		assert.strictEqual(typeof calls[0]?.summary, 'string');
	});

	test('no verdict keeps the run succeeded', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'cv', {
			systemPrompt: 'test', inferenceOnly: true, model: canned,
			runs: { ...fastRuns, outputSchema: outcome, checkOutput: async (output) => (output.status === 'failed' && output.summary === 'never' ? { failed: 'no' } : undefined) },
		});
		const run = await settled(agent, (await agent.submit('what is the weather')).runId);
		assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
		assert.strictEqual(run.cause, undefined);
		assert.ok(outcome.safeParse(run.output).success);
	});

	test('a checkOutput that throws fails the run with a generic message', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'cth', {
			systemPrompt: 'test', inferenceOnly: true, model: canned,
			runs: { ...fastRuns, outputSchema: outcome, checkOutput: () => { throw new Error('db down: arn:aws:iam::123456789012:role/secret'); } },
		});
		const run = await settled(agent, (await agent.submit('what is the weather')).runId);
		assert.strictEqual(run.status, 'failed', JSON.stringify(run));
		assert.strictEqual(run.cause, 'output');
		assert.strictEqual(run.error, 'runs.checkOutput failed.');
		assert.doesNotMatch(JSON.stringify(run), /arn:aws|db down/, 'nothing of the thrown error is stored');
		assert.ok(outcome.safeParse(run.output).success, 'the output is still returned');
	});

	test('a verdict that throws when read fails the run with the generic message', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'cvt', {
			systemPrompt: 'test', inferenceOnly: true, model: canned,
			runs: {
				...fastRuns, outputSchema: outcome,
				checkOutput: () => ({ get failed(): string { throw new Error('getter: arn:aws:iam::123456789012:role/secret'); } }),
			},
		});
		const run = await settled(agent, (await agent.submit('what is the weather')).runId);
		assert.strictEqual(run.status, 'failed', JSON.stringify(run));
		assert.strictEqual(run.cause, 'output');
		assert.strictEqual(run.error, 'runs.checkOutput failed.');
		assert.doesNotMatch(JSON.stringify(run), /arn:aws|getter/, 'nothing of the thrown error is stored');
	});

	test('a checkOutput slower than lostAfterSeconds still records its verdict', TIMEOUT, async () => {
		const agent = new Agent(scope(), 'csl', {
			systemPrompt: 'test', inferenceOnly: true, model: canned,
			// settled() calls getRun() every 20 ms, which records the run lost if heartbeats stop for 300 ms.
			runs: { heartbeatSeconds: 0.05, lostAfterSeconds: 0.3, outputSchema: outcome, checkOutput: async () => { await sleep(900); return { failed: 'checked late' }; } },
		});
		const run = await settled(agent, (await agent.submit('what is the weather')).runId);
		assert.strictEqual(run.status, 'failed', JSON.stringify(run));
		assert.strictEqual(run.cause, 'output');
		assert.strictEqual(run.error, 'checked late');
	});
});

describe('headless runs: listRuns', () => {
	const invalidUsage = (err: unknown) => isBlocksError(err, AgentErrors.InvalidUsage);

	test('lists one owner\'s runs newest first, with filter and pages', TIMEOUT, async () => {
		const agent = new NoDispatchAgent(scope(), 'ls', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			ids.push((await agent.submit(`run ${i}`, { owner: 'tenant-a', sessionKey: 's1' })).runId);
			await sleep(3); // distinct createdAt
		}
		const other = (await agent.submit('b', { owner: 'tenant-b' })).runId;
		const unowned = (await agent.submit('none')).runId;
		await agent.cancelRun(ids[1]);

		const all = await agent.listRuns({ owner: 'tenant-a' });
		assert.deepStrictEqual(all.runs.map((r) => r.runId), [...ids].reverse());
		assert.strictEqual(all.cursor, undefined);
		const summary = all.runs[0];
		assert.strictEqual(summary.owner, 'tenant-a');
		assert.strictEqual(summary.sessionKey, 's1');
		assert.strictEqual(summary.status, 'queued');
		assert.strictEqual(summary.attempt, 1);
		assert.ok(summary.updatedAt >= summary.createdAt);
		assert.ok(!('input' in summary) && !('context' in summary) && !('text' in summary), 'no input or result in a summary');

		const page1 = await agent.listRuns({ owner: 'tenant-a', limit: 2 });
		assert.deepStrictEqual(page1.runs.map((r) => r.runId), [ids[2], ids[1]]);
		assert.ok(page1.cursor);
		const page2 = await agent.listRuns({ owner: 'tenant-a', limit: 2, cursor: page1.cursor });
		assert.deepStrictEqual(page2.runs.map((r) => r.runId), [ids[0]]);
		assert.strictEqual(page2.cursor, undefined);

		const cancelled = await agent.listRuns({ owner: 'tenant-a', status: 'cancelled' });
		assert.deepStrictEqual(cancelled.runs.map((r) => [r.runId, r.cause]), [[ids[1], 'cancelled']]);
		const queuedPage = await agent.listRuns({ owner: 'tenant-a', status: 'queued', limit: 1 });
		assert.deepStrictEqual(queuedPage.runs.map((r) => r.runId), [ids[2]]);
		const queuedNext = await agent.listRuns({ owner: 'tenant-a', status: 'queued', limit: 1, cursor: queuedPage.cursor });
		assert.deepStrictEqual(queuedNext.runs.map((r) => r.runId), [ids[0]], 'the filter skips the cancelled run');

		assert.deepStrictEqual((await agent.listRuns({ owner: 'tenant-b' })).runs.map((r) => r.runId), [other]);
		const defaults = await agent.listRuns();
		assert.deepStrictEqual(defaults.runs.map((r) => r.runId), [unowned]);
		assert.strictEqual(defaults.runs[0].owner, undefined);
	});

	test('rejects a bad limit, status or cursor', async () => {
		const agent = new NoDispatchAgent(scope(), 'lv', { systemPrompt: 'test', inferenceOnly: true, model: canned, runs: fastRuns });
		await agent.submit('a', { owner: 'tenant-a' });
		await agent.submit('b', { owner: 'tenant-a' });
		await agent.submit('c', { owner: 'tenant-b' });
		await agent.submit('d', { owner: 'tenant-b' });
		await assert.rejects(agent.listRuns({ limit: 0 }), invalidUsage);
		await assert.rejects(agent.listRuns({ limit: 101 }), invalidUsage);
		await assert.rejects(agent.listRuns({ limit: 1.5 }), invalidUsage);
		// @ts-expect-error a status that does not exist
		await assert.rejects(agent.listRuns({ status: 'done' }), invalidUsage);
		await assert.rejects(agent.listRuns({ cursor: 'garbage' }), invalidUsage);
		const page = await agent.listRuns({ owner: 'tenant-b', limit: 1 });
		assert.ok(page.cursor);
		await assert.rejects(agent.listRuns({ owner: 'tenant-a', cursor: page.cursor }), invalidUsage, 'another owner\'s cursor');
	});
});

describe('headless runs: AgentCore dispatch', () => {
	test('submit sends the run in the payload, on a session per attempt', async () => {
		const agent = new AwsAgent(scope(), 'aws', { systemPrompt: 'test', inferenceOnly: true, runs: {} });
		const sent: Array<{ runtimeSessionId?: string; payload?: Uint8Array }> = [];
		(agent as unknown as { _agentCore: unknown })._agentCore = { send: async (command: { input: { runtimeSessionId?: string; payload?: Uint8Array } }) => { sent.push(command.input); return {}; } };
		const arnKey = `BB_AGENT_${agent.fullId}_RUNTIME_ARN`;
		process.env[arnKey] = 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/test-runtime';
		let runId: string;
		try {
			({ runId } = await agent.submit('hi', { context: { a: 1 } }));
		} finally {
			delete process.env[arnKey];
		}
		assert.strictEqual(sent.length, 1);
		assert.strictEqual(sent[0].runtimeSessionId, `run-${runId}-a1`);
		const body = JSON.parse(new TextDecoder().decode(sent[0].payload));
		assert.deepStrictEqual(body.run, { runId, attempt: 1 });
		assert.strictEqual(body.prompt, 'hi');
		assert.deepStrictEqual(body.context, { a: 1 });
		assert.strictEqual(body.conversationId, undefined);
	});

	test('the invocation contract accepts and forwards the run', async () => {
		const request = requestSchema.parse({ prompt: 'hi', channelId: 'run/x', run: { runId: runIdFor(DEFAULT_RUN_OWNER), attempt: 1 } });
		assert.ok(request.run);
		assert.throws(() => requestSchema.parse({ channelId: 'c', run: { runId: 'r', attempt: 0 } }));
		const received: Array<Parameters<Parameters<typeof handleInvocation>[0]['invokeTurn']>[0]> = [];
		handleInvocation({ invokeTurn: async (payload) => { received.push(payload); } }, { addAsyncTask: () => 1, completeAsyncTask: () => true }, request, {});
		assert.deepStrictEqual(received[0]?.run, request.run);
	});
});
