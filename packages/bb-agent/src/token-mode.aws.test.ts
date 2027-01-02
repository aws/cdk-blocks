// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `streamingMode: 'token'` and a subscriber whose access is revoked while the model answers. Run with
 * `--conditions=aws-runtime`: Agent, Realtime and KVStore are their AWS-runtime layers, so the
 * revocation is written by `revokeAccess()` and applied by the check in `publish()`. Only the SDK
 * clients are stubbed.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Scope } from '@aws-cdk-blocks/core';
import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { ModelStreamEvent } from '@strands-agents/sdk';
import { Agent } from './index.aws.js';
import { CannedProvider } from './providers/canned.js';
import type { AgentStreamChunk } from './types.js';

type Row = Record<string, unknown> & { connectionId: string; channel: string };
interface Command {
	constructor: { name: string };
	input: {
		Item: Row;
		RequestItems: Record<string, { Keys: Row[] }>;
		ExpressionAttributeValues: Record<string, unknown>;
	};
}

const SDK_CALL_TURNS = 5;

test('a subscriber revoked mid-answer receives no text from a publish that starts after the revocation', async (t) => {
	process.env.AWS_REGION = 'us-east-1';
	process.env.BLOCKS_RT_CALLBACK_URL = 'https://example.execute-api.us-east-1.amazonaws.com/prod';

	/** The connections table: a subscription per subscriber, then the revocation. */
	const rows: Row[] = [];
	const subscribed = new Set<string>();
	t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: Command) => {
		const { input } = command;
		for (let i = 0; i < SDK_CALL_TURNS; i++) await nextTurn();
		switch (command.constructor.name) {
			case 'PutCommand':
				rows.push(input.Item);
				return {};
			case 'BatchGetCommand':
				return {
					Responses: Object.fromEntries(
						Object.entries(input.RequestItems).map(([table, { Keys }]) => [
							table,
							Keys.flatMap((key) =>
								rows.filter(
									(row) => row.connectionId === key.connectionId && row.channel === key.channel,
								),
							),
						]),
					),
				};
			case 'QueryCommand': {
				const channel = Object.values(input.ExpressionAttributeValues).find(
					(v) => typeof v === 'string',
				) as string;
				if (!subscribed.has(channel)) {
					subscribed.add(channel);
					const now = Math.floor(Date.now() / 1000);
					for (const user of ['revoked', 'other']) {
						rows.push({
							connectionId: user,
							channel,
							principal: user,
							tokenIat: now - 1,
							tokenExp: now + 3_600,
							expiresAt: now + 7_200,
						});
					}
				}
				return { Items: rows.filter((row) => row.channel === channel) };
			}
			default:
				throw new Error(`unexpected ${command.constructor.name}`);
		}
	});
	const received: Record<string, AgentStreamChunk[]> = { revoked: [], other: [] };
	t.mock.method(
		ApiGatewayManagementApiClient.prototype,
		'send',
		async ({ input }: { input: { ConnectionId: string; Data: string } }) => {
			for (let i = 0; i < SDK_CALL_TURNS; i++) await nextTurn();
			received[input.ConnectionId].push(JSON.parse(input.Data).data);
			return {};
		},
	);

	const agent = new Agent(new Scope('test-token-mode-aws'), 'a', {
		systemPrompt: 'test',
		model: { deployed: { provider: 'canned' } },
		inferenceOnly: true,
		streamingMode: 'token',
	});
	const { rt } = agent as unknown as { rt: { revokeAccess(principal: string): Promise<void> } };
	const before = Array.from({ length: 60 }, (_, i) => `before${i} `);
	const after = Array.from({ length: 60 }, (_, i) => `after${i} `);
	t.mock.method(CannedProvider.prototype, 'stream', async function* (): AsyncGenerator<ModelStreamEvent> {
		yield { type: 'modelMessageStartEvent', role: 'assistant' };
		yield { type: 'modelContentBlockStartEvent' };
		for (const text of [...before, ...after]) {
			await nextTurn();
			if (text === after[0]) await rt.revokeAccess('revoked');
			yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text } };
		}
		yield { type: 'modelContentBlockStopEvent' };
		yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
	});

	await agent.invokeTurn({ message: 'go', channelId: crypto.randomUUID(), userId: 'token-user' });

	const text = (user: string) => received[user].map((c) => (c.type === 'text-delta' ? c.text : '')).join('');
	assert.equal(text('other'), [...before, ...after].join(''));
	assert.ok(received.other.length < before.length, 'sanity: deltas were joined');
	assert.ok(text('revoked').length > 0 && before.join('').startsWith(text('revoked')), text('revoked'));
	assert.ok(
		received.revoked.every((chunk) => chunk.type === 'text-delta'),
		'no terminal chunk either',
	);
});
