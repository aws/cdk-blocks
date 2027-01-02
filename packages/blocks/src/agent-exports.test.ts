// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { test } from 'node:test';
import * as agentHooks from '@aws-cdk-blocks/bb-agent/client';
import { InterruptError as BlockInterruptError } from '@aws-cdk-blocks/bb-agent';
import * as agentClient from './agent-client.js';
import type { Conversation, Message, MessageMetadata } from '@aws-cdk-blocks/bb-agent';
import {
	type AgentConversation,
	type AgentMessage,
	type AgentMessageMetadata,
	type AgentStreamResult,
	InterruptError,
	type InterruptResponse,
	type JSONValue,
} from './index.js';

// An app depends on `aws-cdk-blocks` only. The Agent README's headless approval loop, its `agentResume`
// backend method and its chat UI need these names; importing them from `@aws-cdk-blocks/bb-agent`
// works only while npm hoists that package, and fails under pnpm or Yarn Plug'n'Play.

test('aws-cdk-blocks exports InterruptError, the same class the Agent throws', () => {
	assert.strictEqual(InterruptError, BlockInterruptError);
	const err: unknown = new InterruptError('paused', [{ id: 'i-1', name: 'approve:refund:t-1' }]);
	assert.ok(err instanceof InterruptError);
});

test("aws-cdk-blocks exports the Agent's conversation, message and resume types (generic names Agent-prefixed)", () => {
	const responses: InterruptResponse[] = [{ interruptId: 'i-1', approved: true }];
	const conversation: AgentConversation = { conversationId: 'c', name: 'c', createdAt: 0, updatedAt: 0 };
	const metadata: AgentMessageMetadata = {};
	const value: JSONValue = { ok: true };
	const messages: AgentMessage[] = [];
	// The prefixed names are the Agent's own types, assignable both ways.
	const sameConversation: Conversation = conversation;
	const sameMetadata: MessageMetadata = metadata;
	const sameMessages: Message[] = messages;
	const back: [AgentConversation, AgentMessageMetadata, AgentMessage[]] = [sameConversation, sameMetadata, sameMessages];
	assert.strictEqual(back.length, 3);
	const channelOf = (result: Pick<AgentStreamResult, 'channelId'>) => result.channelId;
	assert.deepStrictEqual([responses.length, conversation.name, metadata, value, messages, channelOf({ channelId: 'c' })], [1, 'c', {}, { ok: true }, [], 'c']);
});

test("aws-cdk-blocks/agent-client re-exports the Agent's client API (createChat, realtimeTransport)", () => {
	assert.strictEqual(agentClient.createChat, agentHooks.createChat);
	assert.strictEqual(agentClient.realtimeTransport, agentHooks.realtimeTransport);
	assert.deepStrictEqual(Object.keys(agentClient).sort(), Object.keys(agentHooks).sort());
});
