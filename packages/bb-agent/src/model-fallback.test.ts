// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A fallback list (`model.local` / `model.deployed` as an array) when the selected model passes the
 * health check but refuses the call itself (HTTP 401/403, a Bedrock access refusal). The turn moves
 * on to the next candidate, but only while nothing of the turn has happened yet: no text streamed,
 * no tool ran, no earlier model call answered. Each model is an OpenAI-compatible stub server.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Scope, isBlocksError } from '@aws-cdk-blocks/core';
import { z } from 'zod';
import { Agent, AgentErrors } from './index.mock.js';
import type { ModelConfig } from './types.js';

type Reply = { text: string } | { tool: string } | { status: number };

interface Stub {
	config: ModelConfig;
	/** The chat-completion requests the stub received (the `/models` health check is not counted). */
	requests: unknown[];
}

const servers: Server[] = [];
after(() => {
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
});

/** An OpenAI-compatible endpoint that lists `modelId` and answers the n-th chat request with `script(n)`. */
async function stubModel(modelId: string, script: (n: number) => Reply): Promise<Stub> {
	const requests: unknown[] = [];
	const server = createServer(async (req, res) => {
		if (req.method === 'GET' && req.url?.endsWith('/models')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model' }] }));
			return;
		}
		let raw = '';
		for await (const chunk of req) raw += chunk;
		requests.push(JSON.parse(raw));
		const reply = script(requests.length);
		if ('status' in reply) {
			res.writeHead(reply.status, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: { message: `refused with ${reply.status}` } }));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		const base = { id: `c-${requests.length}`, object: 'chat.completion.chunk', created: 0, model: modelId };
		const send = (body: unknown) => res.write(`data: ${JSON.stringify(body)}\n\n`);
		if ('text' in reply) {
			send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply.text }, finish_reason: null }] });
			send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
		} else {
			const call = { index: 0, id: `call-${requests.length}`, type: 'function', function: { name: reply.tool, arguments: '{}' } };
			send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] });
			send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
		}
		res.write('data: [DONE]\n\n');
		res.end();
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return { config: { provider: 'openai-api', modelId, endpoint: `http://127.0.0.1:${port}/v1`, apiKey: 'test' }, requests };
}

let n = 0;
const scope = () => new Scope(`test-model-fallback-${Date.now()}-${n++}`);

describe('a fallback list when the selected model refuses the call', () => {
	test('a 403 on the first model call runs the turn on the next candidate', async () => {
		const refuser = await stubModel('refuser', () => ({ status: 403 }));
		const good = await stubModel('good', () => ({ text: 'from good' }));
		const agent = new Agent(scope(), 'a', { systemPrompt: 's', model: { local: [refuser.config, good.config] } });
		const userId = 'u1';
		const conversationId = await agent.createConversationId(userId);
		const done = await (await agent.stream('hi', { conversationId, userId })).complete();
		assert.strictEqual(done.text, 'from good');
		assert.strictEqual(refuser.requests.length, 1);
		assert.strictEqual(good.requests.length, 1);
		const history = await agent.getConversation(conversationId, { userId });
		assert.deepStrictEqual(history.map((m) => m.role), ['user', 'assistant'], 'one user row, and no error row');
		assert.strictEqual(history[1]?.content, 'from good');
	});

	test('a 401 is a refusal too, and the fallback continues past a second refusing candidate', async () => {
		const unauthorized = await stubModel('unauthorized', () => ({ status: 401 }));
		const forbidden = await stubModel('forbidden', () => ({ status: 403 }));
		const good = await stubModel('good', () => ({ text: 'third' }));
		const agent = new Agent(scope(), 'a', { systemPrompt: 's', inferenceOnly: true, model: { local: [unauthorized.config, forbidden.config, good.config] } });
		const done = await (await agent.stream('hi', { userId: 'u1' })).complete();
		assert.strictEqual(done.text, 'third');
		assert.deepStrictEqual([unauthorized.requests.length, forbidden.requests.length, good.requests.length], [1, 1, 1]);
	});

	test('the next candidate runs the tools, once', async () => {
		let runs = 0;
		const refuser = await stubModel('refuser', () => ({ status: 403 }));
		const good = await stubModel('good', (i) => (i === 1 ? { tool: 'lookup' } : { text: 'done' }));
		const agent = new Agent(scope(), 'a', {
			systemPrompt: 's',
			inferenceOnly: true,
			model: { local: [refuser.config, good.config] },
			tools: (tool) => ({ lookup: tool({ description: 'lookup', parameters: z.object({}), handler: async () => { runs++; return 'ok'; } }) }),
		});
		const done = await (await agent.stream('hi', { userId: 'u1' })).complete();
		assert.strictEqual(done.text, 'done');
		assert.strictEqual(runs, 1);
		assert.deepStrictEqual([refuser.requests.length, good.requests.length], [1, 2]);
	});

	test('a refusal after a tool ran fails the turn, and the next candidate is not called', async () => {
		let runs = 0;
		const first = await stubModel('first', (i) => (i === 1 ? { tool: 'lookup' } : { status: 403 }));
		const second = await stubModel('second', () => ({ text: 'should not run' }));
		const agent = new Agent(scope(), 'a', {
			systemPrompt: 's',
			inferenceOnly: true,
			model: { local: [first.config, second.config] },
			tools: (tool) => ({ lookup: tool({ description: 'lookup', parameters: z.object({}), handler: async () => { runs++; return 'ok'; } }) }),
		});
		await assert.rejects(
			async () => (await agent.stream('hi', { userId: 'u1' })).complete(),
			(err: unknown) => isBlocksError(err, AgentErrors.StreamFailed) || isBlocksError(err, AgentErrors.ModelUnavailable),
		);
		assert.strictEqual(runs, 1, 'the tool ran once');
		assert.strictEqual(second.requests.length, 0, 'the turn did not start again on the next candidate');
	});

	test('an error that is not a refusal (HTTP 400) is not retried on the next candidate', async () => {
		const bad = await stubModel('bad', () => ({ status: 400 }));
		const good = await stubModel('good', () => ({ text: 'should not run' }));
		const agent = new Agent(scope(), 'a', { systemPrompt: 's', inferenceOnly: true, model: { local: [bad.config, good.config] } });
		await assert.rejects(async () => (await agent.stream('hi', { userId: 'u1' })).complete());
		assert.strictEqual(good.requests.length, 0);
	});

	test('a refusal never falls back to the canned provider', async () => {
		// The local Agent appends the canned provider to the list; a refusal still fails the turn.
		const refuser = await stubModel('refuser', () => ({ status: 403 }));
		const agent = new Agent(scope(), 'a', { systemPrompt: 's', inferenceOnly: true, model: { local: refuser.config } });
		await assert.rejects(async () => (await agent.stream('hi', { userId: 'u1' })).complete());
		const explicit = new Agent(scope(), 'b', { systemPrompt: 's', inferenceOnly: true, model: { local: [refuser.config, { provider: 'canned' }] } });
		await assert.rejects(async () => (await explicit.stream('hi', { userId: 'u1' })).complete());
	});
});
