// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// `streamingMode: 'token'`: how the text deltas of a turn reach Realtime when a publish takes longer
// than the model takes to produce the next delta. The model is scripted and every publish is slowed
// down in event-loop turns, so nothing here depends on wall-clock time.

import assert from 'node:assert/strict';
import { describe, type TestContext, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import { Scope } from '@aws-cdk-blocks/core';
import {
	type Message as ModelMessage,
	type ModelStreamEvent,
	ModelThrottledError,
	type SnapshotStorage,
} from '@strands-agents/sdk';
import { z } from 'zod';
import { AgentErrors } from './errors.js';
import { createChat, realtimeTransport } from './index.chat.js';
import { Agent } from './index.mock.js';
import { CannedProvider } from './providers/canned.js';
import type { AgentConfig, AgentStreamChunk } from './types.js';

type Publish = (namespace: string, channel: string, chunk: AgentStreamChunk) => Promise<void>;
type Script = (call: number, messages: ModelMessage[]) => AsyncGenerator<ModelStreamEvent>;

const canned = { deployed: { provider: 'canned' as const }, local: { provider: 'canned' as const } };
const userId = 'token-user';
const PUBLISH_TURNS = 10;

const delta = (text: string): ModelStreamEvent => ({
	type: 'modelContentBlockDeltaEvent',
	delta: { type: 'textDelta', text },
});

/** A text block of `deltas`, one per event-loop turn. */
async function* textBlock(deltas: string[]): AsyncGenerator<ModelStreamEvent> {
	yield { type: 'modelContentBlockStartEvent' };
	for (const text of deltas) {
		await nextTurn();
		yield delta(text);
	}
	yield { type: 'modelContentBlockStopEvent' };
}

async function* toolBlock(name: string, toolUseId: string): AsyncGenerator<ModelStreamEvent> {
	yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name, toolUseId } };
	yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{}' } };
	yield { type: 'modelContentBlockStopEvent' };
}

async function* message(
	stopReason: 'endTurn' | 'toolUse',
	...blocks: AsyncGenerator<ModelStreamEvent>[]
): AsyncGenerator<ModelStreamEvent> {
	yield { type: 'modelMessageStartEvent', role: 'assistant' };
	for (const block of blocks) yield* block;
	yield { type: 'modelMessageStopEvent', stopReason };
}

const words = (count: number, prefix = 'w'): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i} `);

let agents = 0;

/** An agent whose model runs `script` and whose publishes each take {@link PUBLISH_TURNS} event-loop turns. */
function slowAgent(
	t: TestContext,
	script: Script,
	{ config = {}, refuses }: { config?: Partial<AgentConfig>; refuses?: (chunk: AgentStreamChunk) => boolean } = {},
) {
	let calls = 0;
	t.mock.method(CannedProvider.prototype, 'stream', (messages: ModelMessage[]) => script(calls++, messages));
	const agent = new Agent(new Scope(`test-token-mode-${agents++}`), 'a', {
		systemPrompt: 'test',
		model: canned,
		inferenceOnly: true,
		streamingMode: 'token',
		...config,
	});
	/** Chunks in the order their publish started. */
	const started: AgentStreamChunk[] = [];
	let inFlight = 0;
	const internals = agent as unknown as {
		rt: { publish: Publish };
		createStrandsAgent(...args: unknown[]): Promise<{ cancel(): void }>;
	};
	const { rt } = internals;
	let strandsAgent: { cancel(): void } | undefined;
	const createStrandsAgent = internals.createStrandsAgent.bind(agent);
	internals.createStrandsAgent = async (...args) => {
		strandsAgent = await createStrandsAgent(...args);
		return strandsAgent;
	};
	const original = rt.publish.bind(rt);
	rt.publish = async (namespace, channel, chunk) => {
		started.push(chunk);
		assert.equal(++inFlight, 1, 'one publish at a time, or chunks can overtake each other');
		try {
			for (let i = 0; i < PUBLISH_TURNS; i++) await nextTurn();
			if (refuses?.(chunk)) throw new Error('publish failed');
			await original(namespace, channel, chunk);
		} finally {
			inFlight--;
		}
	};
	return {
		agent,
		rt,
		started,
		cancel: () => strandsAgent?.cancel(),
		inFlight: () => inFlight,
		run: (channelId: string = crypto.randomUUID()) =>
			agent.invokeTurn({
				message: 'go',
				channelId,
				userId,
				dispatchId: crypto.randomUUID(),
			}),
	};
}

/** Holds back every text delta until the returned function is called. */
function stallText(rt: { publish: Publish }): () => void {
	const inner = rt.publish;
	let settle = () => {};
	const stalled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	rt.publish = async (namespace, channel, chunk) => {
		if (chunk.type === 'text-delta') await stalled;
		await inner(namespace, channel, chunk);
	};
	return settle;
}

const texts = (chunks: AgentStreamChunk[]): string[] =>
	chunks.filter((c) => c.type === 'text-delta').map((c) => c.text ?? '');

/** The chunks with each run of text deltas joined: what a subscriber sees, whatever the batching. */
function outline(chunks: AgentStreamChunk[]): string[] {
	const seen: string[] = [];
	let text = '';
	const endText = () => {
		if (text) seen.push(`text:${text}`);
		text = '';
	};
	for (const chunk of chunks) {
		if (chunk.type === 'text-delta') text += chunk.text;
		else {
			endText();
			seen.push(chunk.type);
		}
	}
	endText();
	return seen;
}

describe("streamingMode: 'token' with a publish slower than the model", { timeout: 30_000 }, () => {
	test('as long as publishing keeps up with the model, every delta is a chunk of its own, sent at once', async (t) => {
		const deltas = words(50);
		const sentWhenNextIsRead: number[] = [];
		const turn = slowAgent(t, () =>
			message(
				'endTurn',
				(async function* () {
					for (const text of deltas) {
						while (turn.inFlight()) await nextTurn();
						sentWhenNextIsRead.push(texts(turn.started).length);
						yield delta(text);
					}
				})(),
			),
		);
		await turn.run();
		assert.deepEqual(texts(turn.started), deltas);
		assert.deepEqual(sentWhenNextIsRead, [...deltas.keys()], 'nothing waits');
	});

	test('deltas that arrive during a publish go out together in the next one', async (t) => {
		const deltas = words(200);
		const { run, started } = slowAgent(t, () => message('endTurn', textBlock(deltas)));
		await run();
		assert.deepEqual(outline(started), [`text:${deltas.join('')}`, 'done']);
		// One publish spans PUBLISH_TURNS deltas, so about 200 / 10 of them; one per delta would be 200.
		assert.ok(texts(started).length <= 40, `${texts(started).length} publishes for 200 deltas`);
		assert.ok(
			started.every((chunk) => chunk.dispatchId),
			'every chunk names its turn',
		);
	});

	test('the first delta goes out alone, before the model produces the second', async (t) => {
		let publishedBeforeSecond: string[] | undefined;
		const turn = slowAgent(t, () =>
			message(
				'endTurn',
				(async function* () {
					yield delta('first ');
					publishedBeforeSecond = texts(turn.started);
					yield delta('second');
				})(),
			),
		);
		await turn.run();
		assert.deepEqual(publishedBeforeSecond, ['first ']);
	});

	test('all text before a tool call is published before the tool runs', async (t) => {
		let textWhenToolRan: string | undefined;
		let inFlightWhenToolRan: number | undefined;
		const turn = slowAgent(
			t,
			(call) =>
				call === 0
					? message('toolUse', textBlock(words(25, 'a')), toolBlock('lookup', 'tool-1'))
					: message('endTurn', textBlock(words(25, 'b'))),
			{
				config: {
					tools: (tool) => ({
						lookup: tool({
							description: 'lookup',
							parameters: z.object({}),
							handler: async () => {
								textWhenToolRan = texts(turn.started).join('');
								inFlightWhenToolRan = turn.inFlight();
								return {};
							},
						}),
					}),
				},
			},
		);
		await turn.run();
		const [a, b] = [words(25, 'a').join(''), words(25, 'b').join('')];
		assert.deepEqual(outline(turn.started), [`text:${a}`, 'tool-call', 'tool-result', `text:${b}`, 'done']);
		assert.equal(textWhenToolRan, a);
		assert.equal(inFlightWhenToolRan, 0);
	});

	test('all text goes out before the interrupt, and nothing after it', async (t) => {
		const { run, started } = slowAgent(
			t,
			() => message('toolUse', textBlock(words(25)), toolBlock('pay', 'tool-1')),
			{
				config: {
					tools: (tool) => ({
						pay: tool({
							description: 'pay',
							parameters: z.object({}),
							needsApproval: true,
							handler: async () => ({}),
						}),
					}),
				},
			},
		);
		await run();
		assert.deepEqual(outline(started), [`text:${words(25).join('')}`, 'interrupt']);
	});

	test('the text produced before a model error goes out before the error chunk', async (t) => {
		const { run, started } = slowAgent(t, () =>
			message(
				'endTurn',
				(async function* () {
					for (const text of words(25)) yield delta(text);
					throw new Error('model failed');
				})(),
			),
		);
		await run();
		assert.deepEqual(outline(started), [`text:${words(25).join('')}`, 'error']);
	});

	test('a turn cancelled by a cap publishes nothing after its error chunk', async (t) => {
		const { run, started } = slowAgent(
			t,
			(call) => message('toolUse', textBlock(words(25, `${call}-`)), toolBlock('lookup', `tool-${call}`)),
			{
				config: {
					maxLlmCalls: 1,
					tools: (tool) => ({
						lookup: tool({ description: 'lookup', parameters: z.object({}), handler: async () => ({}) }),
					}),
				},
			},
		);
		await run();
		for (let i = 0; i < 5 * PUBLISH_TURNS; i++) await nextTurn();
		assert.deepEqual(outline(started), [`text:${words(25, '0-').join('')}`, 'tool-call', 'tool-result', 'error']);
	});

	test('a failed publish fails the turn: no more text, and the model is no longer read', async (t) => {
		let produced = 0;
		let textPublishes = 0;
		const { run, started } = slowAgent(
			t,
			() =>
				message(
					'endTurn',
					(async function* () {
						for (const text of words(500)) {
							await nextTurn();
							produced++;
							yield delta(text);
						}
					})(),
				),
			{
				refuses: (chunk) => chunk.type === 'text-delta' && ++textPublishes === 2,
			},
		);
		// A rejection nobody handles would fail this test: node:test reports it.
		await run();
		assert.equal(texts(started).length, 2);
		assert.equal(started.at(-1)?.type, 'error');
		assert.ok(produced < 100, `read ${produced} of 500 deltas`);
	});

	test('a failed publish of the last text stops the turn before its tool runs', async (t) => {
		let toolRan = false;
		const { run, started } = slowAgent(
			t,
			() => message('toolUse', textBlock(['only text']), toolBlock('lookup', 'tool-1')),
			{
				config: {
					tools: (tool) => ({
						lookup: tool({
							description: 'lookup',
							parameters: z.object({}),
							handler: async () => {
								toolRan = true;
								return {};
							},
						}),
					}),
				},
				refuses: (chunk) => chunk.type === 'text-delta',
			},
		);
		await run();
		assert.deepEqual(outline(started), ['text:only text', 'error']);
		assert.equal(toolRan, false);
	});

	test('batches stay under the Realtime message limit, however the text is encoded', async (t) => {
		// 6 bytes per character in JSON, 1.2 MB in all.
		const deltas = Array.from({ length: 200 }, () => '\u0001'.repeat(1_000));
		const { run, started } = slowAgent(t, () =>
			message(
				'endTurn',
				(async function* () {
					for (const text of deltas) yield delta(text);
				})(),
			),
		);
		await run();
		assert.equal(texts(started).join(''), deltas.join(''));
		assert.ok(texts(started).length < deltas.length, 'sanity: deltas were joined');
		const largest = Math.max(...texts(started).map((text) => Buffer.byteLength(JSON.stringify(text))));
		// The channel path (up to 1 KiB) and the turn's ids share the 128 KiB with the text.
		assert.ok(largest <= 100 * 1024, `the largest batch takes ${largest} bytes`);
	});

	/** The way Bedrock refuses a model the account has no access to: reported as ModelUnavailable. */
	const modelRefusal = () =>
		new Error('Model stream failed', {
			cause: Object.assign(new Error("You don't have access to the model with the specified model ID."), {
				name: 'AccessDeniedException',
			}),
		});

	const orders: { name: string; refusedText: number; turnsBeforeModelError: number }[] = [
		{ name: 'the publish fails first', refusedText: 1, turnsBeforeModelError: 3 * PUBLISH_TURNS },
		{ name: 'the model fails first, then the publish under way', refusedText: 1, turnsBeforeModelError: 0 },
		{
			name: 'the model fails first, then the publish of the queued text',
			refusedText: 2,
			turnsBeforeModelError: 0,
		},
	];
	for (const { name, refusedText, turnsBeforeModelError } of orders) {
		test(`a model error is reported even if a publish fails too: ${name}`, async (t) => {
			const errors: { message: string; error: unknown }[] = [];
			const logger: ChildLogger = {
				debug() {},
				info() {},
				warn() {},
				error: (message, context) => errors.push({ message, error: context?.error }),
				child: () => logger,
			};
			let textPublishes = 0;
			const { run, started } = slowAgent(
				t,
				() =>
					message(
						'endTurn',
						(async function* () {
							yield delta('one ');
							yield delta('two ');
							for (let i = 0; i < turnsBeforeModelError; i++) await nextTurn();
							throw modelRefusal();
						})(),
					),
				{
					config: { logger },
					refuses: (chunk) => chunk.type === 'text-delta' && ++textPublishes === refusedText,
				},
			);
			await run();
			assert.equal(texts(started).length, refusedText, 'no text goes out after the failed publish');
			assert.equal(started.at(-1)?.type, 'error');
			assert.equal(started.at(-1)?.errorName, AgentErrors.ModelUnavailable);
			assert.deepEqual(
				errors.map((e) => e.error),
				['publish failed', 'Model stream failed'],
			);
		});
	}

	test('a failed publish ends the turn even when the model error after it could be retried', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		let modelCalls = 0;
		const { agent, started } = slowAgent(
			t,
			(call) => {
				modelCalls++;
				return message(
					'endTurn',
					(async function* () {
						yield delta('text ');
						if (call === 0) throw new ModelThrottledError('slow down');
					})(),
				);
			},
			{ refuses: (chunk) => chunk.type === 'text-delta' },
		);
		const { snapshotStorage } = agent as unknown as { snapshotStorage: SnapshotStorage };
		let saved = '';
		snapshotStorage.saveSnapshot = async ({ snapshot }) => {
			saved = JSON.stringify(snapshot);
		};
		let hasEnded = false;
		const conversationId = crypto.randomUUID();
		const turn = agent.invokeTurn({ message: 'go', channelId: conversationId, conversationId, userId });
		const ended = turn.then(() => {
			hasEnded = true;
		});
		while (!hasEnded) {
			await nextTurn();
			t.mock.timers.tick(1_000); // Strands waits before it retries
		}
		await ended;
		assert.equal(modelCalls, 1, 'the model is not called again for a turn that failed');
		assert.match(saved, /"__bbAgentModelCallCount":1\b/, 'no second call counts against maxLlmCalls');
		assert.deepEqual(outline(started), ['text:text ', 'error']);
	});

	for (const fails of [false, true]) {
		test(`the session is saved after the text before it is out${fails ? ', also when the model fails' : ''}`, async (t) => {
			const turn = slowAgent(t, () =>
				message(
					'endTurn',
					(async function* () {
						yield* words(25).map(delta);
						if (fails) throw new Error('model failed');
						yield { type: 'modelContentBlockStopEvent' };
					})(),
				),
			);
			const { snapshotStorage } = turn.agent as unknown as { snapshotStorage: SnapshotStorage };
			const save = snapshotStorage.saveSnapshot.bind(snapshotStorage);
			const textWhenSaved: string[] = [];
			snapshotStorage.saveSnapshot = async (params) => {
				assert.equal(turn.inFlight(), 0, 'no publish is under way');
				textWhenSaved.push(texts(turn.started).join(''));
				await save(params);
			};
			const conversationId = crypto.randomUUID();
			await turn.agent.invokeTurn({ message: 'go', channelId: conversationId, conversationId, userId });
			assert.equal(textWhenSaved.at(-1), words(25).join(''));
		});
	}

	test('while a publish stalls, the model is read up to a bound; once it settles, no text is missing', async (t) => {
		let produced = 0;
		const turn = slowAgent(t, () =>
			message(
				'endTurn',
				(async function* () {
					for (let i = 0; i < 200; i++) {
						await nextTurn();
						produced += 100;
						yield delta('x'.repeat(100));
					}
				})(),
			),
		);
		const settle = stallText(turn.rt);
		const ended = turn.run();
		for (let i = 0; i < 500; i++) await nextTurn();
		assert.ok(produced > 0 && produced <= 2_500, `read ${produced} of 20,000 characters`);
		settle();
		await ended;
		assert.deepEqual(outline(turn.started), [`text:${'x'.repeat(20_000)}`, 'done']);
	});

	test('a cancelled turn publishes the text it read, however late, before its terminal chunk', async (t) => {
		let cancelled = false;
		const turn = slowAgent(t, () =>
			message(
				'endTurn',
				(async function* () {
					for (const [i, text] of words(500).entries()) {
						await nextTurn();
						if (i === 25) {
							turn.cancel();
							cancelled = true;
						}
						yield delta(text);
					}
				})(),
			),
		);
		const settle = stallText(turn.rt);
		const ended = turn.run();
		for (let i = 0; i < 500; i++) await nextTurn();
		assert.equal(cancelled, true);
		assert.deepEqual(turn.started, [], 'no chunk overtakes the text');
		settle();
		await ended;
		for (let i = 0; i < 5 * PUBLISH_TURNS; i++) await nextTurn();
		assert.deepEqual(outline(turn.started), [`text:${words(25).join('')}`, 'done']);
	});

	test('createChat shows the exact text from batched deltas', async (t) => {
		const deltas = words(100);
		const { agent } = slowAgent(t, () => message('endTurn', textBlock(deltas)), {
			config: { inferenceOnly: false },
		});
		let shownByDeltas = '';
		let chunkCount = 0;
		let end = () => {};
		const ended = new Promise<void>((resolve) => {
			end = resolve;
		});
		const chat = createChat({
			transport: realtimeTransport({
				subscribe: async (channelId, handler) => {
					const channel = await agent.getChannel(channelId, { userId });
					return channel.subscribe(typeof handler === 'function' ? handler : handler.onMessage);
				},
				sendMessage: async (channelId, text, conversationId) =>
					JSON.parse(
						JSON.stringify(
							await agent.stream(text, {
								channelId,
								conversationId: conversationId ?? undefined,
								userId,
							}),
						),
					),
				resume: (channelId, responses, conversationId) =>
					agent.resume(channelId, responses, { conversationId: conversationId ?? undefined, userId }),
			}),
			api: {
				createConversation: async () => ({ conversationId: await agent.createConversationId(userId) }),
				getConversation: async (id) => ({ messages: await agent.getConversation(id, { userId }) }),
				getPendingInterrupts: async (id) => ({ interrupts: await agent.getPendingInterrupts(id, { userId }) }),
			},
			onChunk: (chunk) => {
				if (chunk.type === 'text-delta') chunkCount++;
				// onChunk runs before the chunk is applied: at `done`, the message holds the deltas alone.
				if (chunk.type === 'done') {
					shownByDeltas = chat.getMessages().at(-1)?.content ?? '';
					end();
				}
			},
		});
		await chat.sendMessage('go');
		await ended;
		assert.equal(shownByDeltas, deltas.join(''));
		assert.ok(chunkCount < deltas.length / 2, `${chunkCount} chunks for ${deltas.length} deltas`);
	});
});
