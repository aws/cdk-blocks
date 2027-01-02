// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the conversation reads cost on DynamoDB. Run with `--conditions=aws-runtime`: the mock has no
 * page size, so only the AWS layer shows how many rows a call reads and in how many requests.
 *
 * A Query without a `Limit` reads up to 1 MB, however few rows its caller goes on to use.
 */
import assert from 'node:assert';
import { describe, test } from 'node:test';
import { Scope } from '@aws-cdk-blocks/core';
import type { z } from 'zod';
import { Agent } from './index.aws.js';
import type { messageSchema } from './schemas.js';

type Row = z.input<typeof messageSchema>;

const OWNER = 'owner';
const CONVERSATION = 'conv';
const PAGE_BYTES = 1024 * 1024;
/** DynamoDB reads `Limit` as a 32-bit integer. */
const MAX_LIMIT = 2 ** 31 - 1;

/** Rows oldest first, with ids in that order. */
function history(...parts: Array<Array<Pick<Row, 'role'> & Partial<Row>>>): Row[] {
	return parts.flat().map((part, i) => ({
		conversationId: CONVERSATION,
		messageId: String(i).padStart(8, '0'),
		content: '',
		contentType: 'text',
		userId: OWNER,
		createdAt: i,
		metadata: '{}',
		...part,
	}));
}

const repeat = <T>(times: number, rows: (i: number) => T[]): T[] => Array.from({ length: times }, (_, i) => rows(i)).flat();

const text = 'x'.repeat(400);
const finishedTurns = (turns: number) =>
	repeat(turns, () => [
		{ role: 'user' as const, content: text },
		{ role: 'assistant' as const, content: text },
	]);
const toolCalls = (calls: number) =>
	repeat(calls, () => [{ role: 'tool-call' as const }, { role: 'tool-result' as const }]);
const interrupt = (ids: string[]) => [
	{ role: 'interrupt' as const, metadata: JSON.stringify({ interrupts: ids.map((id) => ({ id, name: `approve:${id}` })) }) },
];
const approvals = (ids: string[]) =>
	ids.map((interruptId) => ({ role: 'approval' as const, metadata: JSON.stringify({ interruptId, approved: true }) }));

/** The parts of the GetCommand and QueryCommand inputs that the fake tables read. */
interface GetInput {
	Key: { userId: string; conversationId: string };
}
interface QueryInput {
	ScanIndexForward?: boolean;
	Limit?: number;
	ExclusiveStartKey?: { messageId: string };
}
/** The agent's two stores, down to the document client the tests replace. */
interface Stores {
	conversations: { docClient: { send(command: { input: GetInput }): Promise<object> } };
	messages: { docClient: { send(command: { input: QueryInput }): Promise<object> } };
}

let agents = 0;

/** An agent whose DynamoDB holds one conversation of `OWNER`. `queries` lists the rows each Query on its messages read. */
function agentWith(rows: Row[]) {
	const agent = new Agent(new Scope(`history-reads-${++agents}`), 'agent', { systemPrompt: 'test' });
	const newestFirst = [...rows].reverse();
	const queries: number[] = [];
	// The stores are private and build their own client, so there is no typed way in.
	const stores = agent as unknown as Stores;
	stores.conversations.docClient = {
		send: async ({ input }) =>
			input.Key.userId === OWNER && input.Key.conversationId === CONVERSATION
				? { Item: { ...input.Key, name: '', createdAt: 0, updatedAt: 0 } }
				: {},
	};
	stores.messages.docClient = {
		send: async ({ input }) => {
			assert.strictEqual(input.ScanIndexForward, false, 'the newest rows are read first');
			assert.ok(input.Limit === undefined || input.Limit <= MAX_LIMIT, `DynamoDB refuses Limit ${input.Limit}`);
			const after = input.ExclusiveStartKey?.messageId;
			const start = after ? newestFirst.findIndex((row) => row.messageId === after) + 1 : 0;
			let end = start;
			let bytes = 0;
			while (end < newestFirst.length && end - start !== input.Limit) {
				bytes += JSON.stringify(newestFirst[end]).length;
				if (bytes > PAGE_BYTES) break;
				end++;
			}
			queries.push(end - start);
			const more = end < newestFirst.length || end - start === input.Limit;
			const last = newestFirst[end - 1];
			return {
				Items: newestFirst.slice(start, end),
				...(more && last && { LastEvaluatedKey: { conversationId: CONVERSATION, messageId: last.messageId } }),
			};
		},
	};
	return { agent, queries };
}

describe('getConversation({ limit }) on DynamoDB', () => {
	for (const turns of [20, 2000]) {
		test(`reads only the rows it returns, from a conversation of ${turns} turns`, async () => {
			const { agent, queries } = agentWith(history(finishedTurns(turns)));
			const limited = await agent.getConversation(CONVERSATION, { userId: OWNER, limit: 10 });
			assert.deepStrictEqual(queries, [10]);
			const all = await agent.getConversation(CONVERSATION, { userId: OWNER });
			assert.strictEqual(all.length, turns * 2);
			assert.deepStrictEqual(limited, all.slice(-10));
		});
	}

	test('returns every message for a limit that DynamoDB would refuse', async () => {
		const { agent } = agentWith(history(finishedTurns(3)));
		const messages = await agent.getConversation(CONVERSATION, { userId: OWNER, limit: Number.MAX_SAFE_INTEGER });
		assert.strictEqual(messages.length, 6);
	});
});

describe('getPendingInterrupts() on DynamoDB', () => {
	test('reads as many rows from a long conversation as from a short one', async () => {
		const reads: number[][] = [];
		for (const turns of [20, 2000]) {
			const { agent, queries } = agentWith(history(finishedTurns(turns)));
			assert.deepStrictEqual(await agent.getPendingInterrupts(CONVERSATION, { userId: OWNER }), []);
			reads.push(queries);
		}
		assert.strictEqual(reads[0].length, 1);
		assert.ok(reads[0][0] < 40, `read ${reads[0][0]} of 40 rows`);
		assert.deepStrictEqual(reads[1], reads[0]);
	});

	const ids = Array.from({ length: 400 }, (_, i) => `i${i}`);
	const older = [...interrupt(['old']), ...finishedTurns(5)];
	for (const [name, rows, pending] of [
		['a tool-heavy turn', [older, interrupt(['a', 'b']), approvals(['a']), [{ role: 'user' }], toolCalls(30)], ['b']],
		['a turn of 500 tool calls', [older, interrupt(['a', 'b']), approvals(['a']), toolCalls(500)], ['b']],
		['many approvals', [older, interrupt(ids), approvals(ids.slice(1))], ['i0']],
		['approvals of every interrupt', [older, interrupt(ids), approvals(ids)], []],
	] satisfies Array<[string, Parameters<typeof history>, string[]]>) {
		test(`finds an interrupt behind ${name}`, async () => {
			const { agent } = agentWith(history(...rows));
			const found = await agent.getPendingInterrupts(CONVERSATION, { userId: OWNER });
			assert.deepStrictEqual(
				found.map(({ id }) => id),
				pending,
			);
		});
	}

	test('takes at most two requests more than a read of the whole conversation when no row ends the search', async () => {
		const rows = history(repeat(10_000, () => [{ role: 'user' as const, content: text }]));
		const whole = agentWith(rows);
		await whole.agent.getConversation(CONVERSATION, { userId: OWNER });
		assert.ok(whole.queries.length > 3, 'the conversation spans several DynamoDB pages');

		const { agent, queries } = agentWith(rows);
		assert.deepStrictEqual(await agent.getPendingInterrupts(CONVERSATION, { userId: OWNER }), []);
		assert.strictEqual(
			queries.reduce((total, read) => total + read, 0),
			rows.length,
			'every row is read once',
		);
		assert.ok(queries.length <= whole.queries.length + 2, `${queries.length} requests, ${whole.queries.length} for the whole conversation`);
	});
});

test('a caller who does not own the conversation reads none of its messages', async () => {
	const { agent, queries } = agentWith(history(interrupt(['a'])));
	assert.deepStrictEqual(await agent.getConversation(CONVERSATION, { userId: 'other', limit: 5 }), []);
	assert.deepStrictEqual(await agent.getPendingInterrupts(CONVERSATION, { userId: 'other' }), []);
	assert.deepStrictEqual(queries, []);
	assert.strictEqual((await agent.getPendingInterrupts(CONVERSATION, { userId: OWNER })).length, 1);
});
