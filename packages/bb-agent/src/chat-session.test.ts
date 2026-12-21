// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Who owns what in the chat clients: one session per open conversation, one turn per send. The
// tests drive createChat and useChat through the same hand-settled backend.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createChat, realtimeTransport } from './index.chat.js';
import { type ChatMessage, useChat } from './index.hooks.js';
import type { AgentStreamChunk } from './types.js';

/** Let every pending microtask run. */
function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

interface Call {
	name: string;
	/** The conversation it is for, or the channel. Null while the chat has no conversation. */
	id: string | null;
	resolve(value?: unknown): void;
	reject(err: Error): void;
	settled: boolean;
}

interface Subscription {
	channelId: string;
	open: boolean;
	push(chunk: AgentStreamChunk): void;
	reconnect(): void;
	disconnect(reason: 'error' | 'timeout'): void;
}

type Surface = 'createChat' | 'useChat';
const surfaces: Surface[] = ['createChat', 'useChat'];

/** The part both clients share. `newConversation` exists on createChat only. */
interface Chat {
	sendMessage(text: string): Promise<unknown>;
	resume(interruptId: string): Promise<unknown>;
	loadConversation(id: string): Promise<void>;
	newConversation?(): void;
	destroy(): void;
	getMessages(): ChatMessage[];
	isLoading(): boolean;
	getConversationId(): string | null;
}

interface Callbacks {
	onMessagesChange?(messages: ChatMessage[]): void;
	onLoadingChange?(isLoading: boolean): void;
	onChunk?(chunk: AgentStreamChunk): void;
	onError?(message: string): void;
	onInterrupt?(ids: string[]): void;
}

/**
 * A chat on a backend whose every call waits in `calls` for the test to settle it. A subscription
 * is recorded when its handle arrives, and `open` says whether the chat closed it.
 */
function harness(surface: Surface, callbacks: Callbacks = {}) {
	const calls: Call[] = [];
	const subscriptions: Subscription[] = [];

	function call<T>(name: string, id: string | null, onResolve: (value: unknown) => T): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const entry: Call = {
				name,
				id,
				settled: false,
				resolve(value) {
					entry.settled = true;
					resolve(onResolve(value));
				},
				reject(err) {
					entry.settled = true;
					reject(err);
				},
			};
			calls.push(entry);
		});
	}

	const api = {
		createConversation: () =>
			call('createConversation', null, (value) => ({ conversationId: String(value ?? 'conv-new') })),
		getConversation: (id: string) =>
			call('getConversation', id, (value) => ({
				messages: (value ?? []) as { role: string; content: string; metadata?: unknown }[],
			})),
		getPendingInterrupts: (id: string) =>
			call('getPendingInterrupts', id, (value) => ({
				interrupts: (value ?? []) as { id: string; name: string }[],
			})),
	};
	const send = (id: string | null) => call('send', id, () => undefined);

	type Handler =
		| ((chunk: AgentStreamChunk) => void)
		| {
				onMessage(chunk: AgentStreamChunk): void;
				onReconnect?(): void;
				onDisconnect?(reason: 'error' | 'timeout'): void;
		  };
	const subscribe = (channelId: string, handler: Handler) =>
		call('subscribe', channelId, () => {
			const options = typeof handler === 'function' ? { onMessage: handler } : handler;
			const subscription: Subscription = {
				channelId,
				open: true,
				push: (chunk) => options.onMessage(chunk),
				reconnect: () => options.onReconnect?.(),
				disconnect: (reason) => options.onDisconnect?.(reason),
			};
			subscriptions.push(subscription);
			return {
				established: call('established', channelId, () => undefined),
				unsubscribe() {
					subscription.open = false;
				},
			};
		});

	const { onInterrupt, ...shared } = callbacks;
	let chat: Chat;
	if (surface === 'createChat') {
		const created = createChat({
			transport: realtimeTransport({
				subscribe,
				sendMessage: (_channelId, _message, id) => send(id),
				resume: (_channelId, _responses, id) => send(id),
			}),
			api,
			...shared,
			onInterrupt: (interrupts) => onInterrupt?.(interrupts.map((i) => i.interruptId)),
		});
		const resume = (interruptId: string) =>
			created.sendMessage({ interruptResponses: [{ interruptId, approved: true }] });
		chat = { ...created, resume };
	} else {
		const created = useChat({
			api: { ...api, sendMessage: (id) => send(id), resume: (id) => send(id) },
			subscribe,
			...shared,
			onInterrupt: (interrupts) => onInterrupt?.(interrupts.map((i) => i.id)),
		});
		chat = { ...created, resume: (interruptId) => created.respondToInterrupt([{ interruptId, approved: true }]) };
	}

	return {
		chat,
		calls,
		subscriptions,
		/** Settle the oldest pending call of that name, then let the chat act on it. */
		async resolve(name: string, value?: unknown) {
			await flush();
			const pending = calls.find((c) => c.name === name && !c.settled);
			assert.ok(pending, `a ${name} call is pending, got: ${calls.map((c) => `${c.name}(${c.settled})`)}`);
			pending.resolve(value);
			await flush();
		},
		/** Settle everything a send needs, up to the backend accepting the turn. */
		async accept() {
			for (const name of ['createConversation', 'subscribe', 'established', 'send']) {
				await flush();
				const pending = calls.find((c) => c.name === name && !c.settled);
				pending?.resolve();
			}
			await flush();
		},
		/** The subscription the chat opened last. */
		live(): Subscription {
			const last = subscriptions[subscriptions.length - 1];
			assert.ok(last, 'a subscription was opened');
			return last;
		},
	};
}

const shown = (chat: Chat) => chat.getMessages().map((m) => `${m.role}: ${m.content}`);
const user = (content: string) => ({ role: 'user', content });
const assistant = (content: string) => ({ role: 'assistant', content });

for (const surface of surfaces) {
	describe(`${surface}: loadConversation() while something is in flight`, () => {
		/** A chat that shows conversation A, whose load is finished. */
		async function openA(callbacks: Callbacks = {}) {
			const h = harness(surface, callbacks);
			void h.chat.loadConversation('A');
			await load(h, [user('Q-A'), assistant('A-A')]);
			return h;
		}
		async function load(h: ReturnType<typeof harness>, history: unknown[]) {
			if (surface === 'useChat') {
				await h.resolve('subscribe');
				await h.resolve('established');
			}
			await h.resolve('getConversation', history);
			await h.resolve('getPendingInterrupts');
		}

		test('until the history arrives, the previous messages stay and loading is false', async () => {
			const events: string[] = [];
			const h = await openA({
				onMessagesChange: () => events.push('messages'),
				onLoadingChange: (l) => events.push(`loading=${l}`),
			});
			events.length = 0;

			const loading = h.chat.loadConversation('B');
			await flush();
			assert.equal(h.chat.getConversationId(), 'B', 'the id changes at once');
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A']);
			assert.equal(h.chat.isLoading(), false);
			assert.deepEqual(events, []);

			await load(h, [user('Q-B')]);
			await loading;
			assert.deepEqual(shown(h.chat), ['user: Q-B']);
			assert.deepEqual(events, ['messages']);
			h.chat.destroy();
		});

		test('a failed load keeps the previous messages, and the next one can succeed', async () => {
			const h = await openA();
			const failing = assert.rejects(h.chat.loadConversation('B'), /no history/);
			if (surface === 'useChat') {
				await h.resolve('subscribe');
				await h.resolve('established');
			}
			h.calls.find((c) => c.name === 'getConversation' && !c.settled)?.reject(new Error('no history'));
			await failing;
			assert.equal(h.chat.getConversationId(), 'B');
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A']);

			void h.chat.loadConversation('B');
			await load(h, [user('Q-B')]);
			assert.deepEqual(shown(h.chat), ['user: Q-B']);
			h.chat.destroy();
		});

		test('opening another conversation abandons the turn: loading clears once and its late output is dropped', async () => {
			const seen: string[] = [];
			const h = await openA({
				onLoadingChange: (l) => seen.push(`loading=${l}`),
				onChunk: (c) => seen.push(c.type),
				onError: (e) => seen.push(e),
				onInterrupt: (ids) => seen.push(...ids),
			});
			void h.chat.sendMessage('Q2');
			await h.accept();
			const turnOfA = h.live();
			turnOfA.push({ type: 'text-delta', text: 'partial' });
			await flush();

			const loading = h.chat.loadConversation('B');
			assert.equal(h.chat.isLoading(), false);
			assert.equal(turnOfA.open, false, 'its subscription is closed at once');
			turnOfA.push({ type: 'text-delta', text: 'late' });
			turnOfA.push({ type: 'interrupt', interrupts: [{ id: 'int-A', name: 'approve:x' }] });
			await load(h, [user('Q-B')]);
			await loading;

			assert.deepEqual(seen, ['loading=true', 'text-delta', 'loading=false']);
			assert.deepEqual(shown(h.chat), ['user: Q-B']);
			h.chat.destroy();
		});

		test('reloading the open conversation leaves its turn running and in view', async () => {
			const seen: string[] = [];
			const h = await openA({ onLoadingChange: (l) => seen.push(`loading=${l}`) });
			void h.chat.sendMessage('Q2');
			await h.accept();
			h.live().push({ type: 'text-delta', text: 'par' });
			await flush();

			const reloading = h.chat.loadConversation('A');
			assert.equal(h.chat.isLoading(), true, 'the turn is still running');
			// The turn's user row is saved, its answer is not.
			await load(h, [user('Q-A'), assistant('A-A'), user('Q2')]);
			await reloading;
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A', 'user: Q2', 'assistant: par']);

			h.live().push({ type: 'text-delta', text: 'tial' });
			await flush();
			assert.equal(shown(h.chat).at(-1), 'assistant: partial');
			h.live().push({ type: 'done' });
			await flush();
			assert.equal(h.chat.isLoading(), false);
			assert.deepEqual(seen, ['loading=true', 'loading=false']);
			h.chat.destroy();
		});

		test('a reload that is behind the turn does not remove its message', async () => {
			const h = await openA();
			void h.chat.sendMessage('Q2');
			await h.accept();
			void h.chat.loadConversation('A');
			await load(h, [user('Q-A'), assistant('A-A')]); // the user row is not visible yet
			assert.deepEqual(shown(h.chat), ['user: Q-A', 'assistant: A-A', 'user: Q2', 'assistant: ']);
			h.chat.destroy();
		});

		test('a reload that already has the answer does not show it twice', async () => {
			const h = await openA();
			void h.chat.sendMessage('Q2');
			await h.accept();
			h.live().push({ type: 'text-delta', text: 'par' });
			await flush();
			void h.chat.loadConversation('A');
			const saved = [user('Q-A'), assistant('A-A'), user('Q2'), assistant('partial')];
			await load(h, saved);
			h.live().push({ type: 'text-delta', text: 'tial' });
			h.live().push({ type: 'done', text: 'partial' });
			await flush();
			assert.deepEqual(
				shown(h.chat),
				saved.map((m) => `${m.role}: ${m.content}`),
			);
			assert.equal(h.chat.isLoading(), false);
			h.chat.destroy();
		});

		test('a message sent before the history arrives is kept, without the previous conversation', async () => {
			const rendered: string[][] = [];
			const h = await openA({
				onMessagesChange: (messages) => rendered.push(messages.map((m) => `${m.role}: ${m.content}`)),
			});
			rendered.length = 0;
			void h.chat.loadConversation('B');
			void h.chat.sendMessage('Q2');
			await h.accept();
			assert.deepEqual(rendered[0], ['user: Q2', 'assistant: '], "no message of A is shown in B's list");
			await h.resolve('getConversation', [user('Q-B'), assistant('A-B')]);
			assert.deepEqual(shown(h.chat), ['user: Q-B', 'assistant: A-B', 'user: Q2', 'assistant: ']);
			h.live().push({ type: 'text-delta', text: 'answer' });
			h.live().push({ type: 'done' });
			await flush();
			assert.deepEqual(shown(h.chat), ['user: Q-B', 'assistant: A-B', 'user: Q2', 'assistant: answer']);
			h.chat.destroy();
		});

		test('a message sent and answered before the history arrives is kept', async () => {
			const h = await openA();
			void h.chat.loadConversation('B');
			void h.chat.sendMessage('Q2');
			await h.accept();
			h.live().push({ type: 'done', text: 'answer' });
			await flush();
			await h.resolve('getConversation', [user('Q-B'), assistant('A-B')]);
			assert.deepEqual(shown(h.chat), ['user: Q-B', 'assistant: A-B', 'user: Q2', 'assistant: answer']);
			h.chat.destroy();
		});
	});

	describe(`${surface}: a turn owns its state`, () => {
		test('a resume sent from onInterrupt keeps loading while the paused turn finishes', async () => {
			const loading: boolean[] = [];
			const h = harness(surface, {
				onLoadingChange: (l) => loading.push(l),
				onInterrupt: ([id]) => void h.chat.resume(id),
			});
			void h.chat.sendMessage('Q');
			await h.accept();
			h.live().push({ type: 'interrupt', interrupts: [{ id: 'i1', name: 'approve:x' }] });
			await h.accept();
			assert.deepEqual(loading, [true, false, true]);
			assert.equal(h.chat.isLoading(), true);
			h.live().push({ type: 'done', text: 'approved' });
			await flush();
			assert.deepEqual(loading, [true, false, true, false]);
			assert.equal(shown(h.chat).at(-1), 'assistant: approved');
			h.chat.destroy();
		});

		test("a turn's error is reported once even when its loading callback already sent the next message", async () => {
			const errors: string[] = [];
			let resend = true;
			const h = harness(surface, {
				onLoadingChange: (l) => {
					if (l || !resend) return;
					resend = false;
					void h.chat.sendMessage('again');
				},
				onError: (e) => errors.push(e),
			});
			void h.chat.sendMessage('Q');
			await h.accept();
			h.live().push({ type: 'error', error: 'first' });
			await h.accept();
			assert.equal(h.chat.isLoading(), true, 'the second turn runs');
			h.live().push({ type: 'error', error: 'second' });
			await flush();
			assert.deepEqual(errors, ['first', 'second']);
			h.chat.destroy();
		});

		test('destroy() from a callback stops everything after it', async () => {
			const seen: string[] = [];
			const h = harness(surface, {
				onChunk: () => h.chat.destroy(),
				onMessagesChange: () => seen.push('messages'),
				onLoadingChange: () => seen.push('loading'),
				onError: () => seen.push('error'),
			});
			void h.chat.sendMessage('Q');
			await h.accept();
			seen.length = 0;
			h.live().push({ type: 'error', error: 'boom' });
			await flush();
			assert.deepEqual(seen, []);
			assert.equal(h.live().open, false);
		});

		test('a destroyed chat calls neither the app nor the backend', async () => {
			let callbacks = 0;
			const count = () => void callbacks++;
			const h = harness(surface, { onMessagesChange: count, onLoadingChange: count });
			h.chat.destroy();
			await h.chat.sendMessage('Q');
			await h.chat.loadConversation('A');
			h.chat.newConversation?.();
			assert.equal(callbacks, 0);
			assert.deepEqual(h.calls, []);
		});
	});
}

describe('useChat: the subscription outlives a turn', () => {
	test('a send that waits for the subscription survives a reload that replaces it', async () => {
		const h = harness('useChat');
		void h.chat.loadConversation('A');
		const sent = h.chat.sendMessage('Q');
		void h.chat.loadConversation('A');
		await h.resolve('subscribe'); // the first load's, already replaced
		assert.equal(h.live().open, false);
		await h.resolve('subscribe');
		for (const c of h.calls.filter((c) => c.name === 'established')) c.resolve();
		await h.resolve('send');
		await sent;
		assert.equal(h.subscriptions.filter((s) => s.open).length, 1);
		assert.equal(h.chat.isLoading(), true);
		h.chat.destroy();
	});

	test('two first messages sent at once share one conversation and one subscription', async () => {
		const h = harness('useChat');
		void h.chat.sendMessage('Q1');
		void h.chat.sendMessage('Q2');
		await h.resolve('createConversation', 'c1');
		await h.resolve('createConversation', 'c2');
		await h.accept();
		assert.equal(h.chat.getConversationId(), 'c1');
		assert.deepEqual(
			h.calls.filter((c) => c.name === 'send').map((c) => c.id),
			['c1', 'c1'],
		);
		assert.deepEqual(
			h.subscriptions.map((s) => s.channelId),
			['c1'],
		);
		h.chat.destroy();
	});
});

// ── Random interleavings ─────────────────────────────────────────────────────

/** A small seeded generator (mulberry32), so a failing run can be replayed. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * One random run: the app calls and the backend's answers in any order, each call resolved, rejected
 * or never settled. Every text and interrupt id names the conversation it belongs to (`A|...`), and
 * a sent message names the visit it was sent in, so what the app is shown can be checked.
 */
async function randomRun(surface: Surface, seed: number): Promise<string[]> {
	const random = seeded(seed);
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
	const problems: string[] = [];
	let destroyed = false;
	let created = 0;
	/** Counts the conversations opened: a message sent in one visit must not show in the next. */
	let visit = 0;

	const check = (callback: string, texts: string[]) => {
		if (destroyed) problems.push(`${callback} after destroy()`);
		const open = h.chat.getConversationId();
		for (const text of texts) {
			for (const [, owner] of text.matchAll(/([\w-]+)\|/g)) {
				const belongs = owner.startsWith('visit') ? owner === `visit${visit}` : owner === open;
				if (!belongs) problems.push(`${callback}: "${text}" shown in ${open} (visit ${visit})`);
			}
		}
	};
	const h = harness(surface, {
		onMessagesChange: (messages) =>
			check(
				'onMessagesChange',
				messages.map((m) => m.content),
			),
		onLoadingChange: () => check('onLoadingChange', []),
		onChunk: (chunk) => check('onChunk', [chunk.text ?? '']),
		onError: (message) => check('onError', [message]),
		onInterrupt: (ids) => check('onInterrupt', ids),
	});

	const settle = () => {
		const pending = h.calls.filter((c) => !c.settled);
		if (!pending.length) return;
		const call = pick(pending);
		const outcome = random();
		if (outcome < 0.2) return void call.reject(new Error(`${call.id ?? 'none'}| failed`.replace('none|', '')));
		if (outcome < 0.25) {
			call.settled = true; // never answered
			return;
		}
		if (call.name === 'createConversation') call.resolve(`new-${++created}`);
		else if (call.name === 'getConversation') call.resolve([user(`${call.id}|q`), assistant(`${call.id}|a`)]);
		else if (call.name === 'getPendingInterrupts')
			call.resolve(random() < 0.5 ? [{ id: `${call.id}|int`, name: 'approve:x' }] : []);
		else call.resolve();
	};
	/** An event on any subscription ever opened: a closed one can still have some buffered. */
	const stream = () => {
		if (!h.subscriptions.length) return;
		const subscription = random() < 0.7 ? h.live() : pick(h.subscriptions);
		const own = `${subscription.channelId}|`;
		const event = random();
		if (event < 0.5) subscription.push({ type: 'text-delta', text: `${own}d ` });
		else if (event < 0.65) subscription.push({ type: 'done', text: `${own}done` });
		else if (event < 0.72) subscription.push({ type: 'error', error: `${own}boom` });
		else if (event < 0.82)
			subscription.push({ type: 'interrupt', interrupts: [{ id: `${own}live`, name: 'approve:x' }] });
		else if (event < 0.9) subscription.disconnect('error');
		else subscription.reconnect();
	};
	const leave = (next: string | null) => {
		if (next === null || next !== h.chat.getConversationId()) visit++;
	};
	const act = () => {
		const action = random();
		if (action < 0.45) void h.chat.sendMessage(`visit${visit}|hi`).catch(() => {});
		else if (action < 0.6) void h.chat.resume(`${h.chat.getConversationId()}|int`).catch(() => {});
		else if (action < 0.85 || !h.chat.newConversation) {
			const id = pick(['A', 'B', 'C']);
			leave(id);
			void h.chat.loadConversation(id).catch(() => {});
		} else {
			leave(null);
			h.chat.newConversation();
			if (h.chat.isLoading()) problems.push('loading right after newConversation()');
		}
	};
	/** The number of open subscriptions, once those that arrived late had the chance to be closed. */
	const checkSubscriptions = async (allowed: number) => {
		await flush();
		const open = h.subscriptions.filter((s) => s.open).length;
		if (open > allowed) problems.push(`${open} open subscriptions, at most ${allowed} expected`);
	};

	const steps = 20 + Math.floor(random() * 40);
	for (let i = 0; i < steps; i++) {
		const kind = random();
		if (kind < 0.25) act();
		else if (kind < 0.75) settle();
		else stream();
		// Sometimes the next step comes a few microtasks later, sometimes in the same job.
		const gap = random();
		if (gap < 0.4) await checkSubscriptions(1);
		else for (let hops = Math.floor(gap * 8); hops > 0; hops--) await Promise.resolve();
	}
	h.chat.destroy();
	destroyed = true;
	for (let i = 0; i < 20; i++) {
		if (random() < 0.7) settle();
		else stream();
		if (random() < 0.5) await Promise.resolve();
	}
	for (const call of h.calls.filter((c) => !c.settled)) call.resolve();
	await checkSubscriptions(0);
	return problems;
}

for (const surface of surfaces) {
	test(`${surface}: any interleaving of calls and answers only shows the open conversation`, async (t) => {
		t.mock.method(console, 'warn', () => {}); // useChat logs each refused subscription
		for (let seed = 1; seed <= 400; seed++) {
			assert.deepEqual(await randomRun(surface, seed), [], `seed ${seed}`);
		}
	});
}
