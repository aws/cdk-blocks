/**
 * Parallel tool calls through an `openai-api` model.
 *
 * An OpenAI-compatible server streams two tool calls in one assistant message as
 * one `tool_calls` delta per call (`index` 0 and 1) before `finish_reason:
 * 'tool_calls'`. Every call must run, be saved as a `tool-call` row, and have its
 * result sent back to the model. The stub server below listens on 127.0.0.1 only
 * and answers from a script, so the test needs no network and no real model.
 */

import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Scope } from '@aws-cdk-blocks/core';
import { z } from 'zod';
import { Agent } from './index.mock.js';

interface ChatRequest {
	model: string;
	messages: Array<{ role: string; content?: unknown; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>;
}

type StubReply = { text: string } | { toolCalls: Array<{ id: string; name: string; args: unknown }> };

/** A scripted OpenAI-compatible `/chat/completions` server that streams SSE chunks. */
async function startOpenAIStub(script: (body: ChatRequest) => StubReply) {
	const requests: ChatRequest[] = [];
	const server = createServer(async (req: IncomingMessage, res) => {
		if (req.method === 'GET') {
			// The Agent's model health check lists models before the first turn.
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model', object: 'model' }] }));
			return;
		}
		let raw = '';
		for await (const chunk of req) raw += chunk;
		const body = JSON.parse(raw) as ChatRequest;
		requests.push(body);
		const reply = script(body);
		const base = {
			id: `chatcmpl-${requests.length}`,
			object: 'chat.completion.chunk',
			created: 0,
			model: body.model,
		};
		const send = (choice: unknown) => res.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		send({ index: 0, delta: { role: 'assistant' }, finish_reason: null });
		if ('text' in reply) {
			send({ index: 0, delta: { content: reply.text }, finish_reason: null });
			send({ index: 0, delta: {}, finish_reason: 'stop' });
		} else {
			reply.toolCalls.forEach((call, index) => {
				send({
					index: 0,
					delta: {
						tool_calls: [
							{
								index,
								id: call.id,
								type: 'function',
								function: { name: call.name, arguments: JSON.stringify(call.args) },
							},
						],
					},
					finish_reason: null,
				});
			});
			send({ index: 0, delta: {}, finish_reason: 'tool_calls' });
		}
		res.write(
			`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
		);
		res.end('data: [DONE]\n\n');
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

test('an openai-api model that asks for two tool calls at once runs both and sends both results back', async (t) => {
	const cwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'bb-agent-openai-parallel-'));
	process.chdir(dir);
	const stub = await startOpenAIStub((body) =>
		body.messages.at(-1)?.role === 'tool'
			? { text: 'Both lookups done.' }
			: {
					toolCalls: [
						{ id: 'call_a', name: 'lookup', args: { city: 'Lisbon' } },
						{ id: 'call_b', name: 'lookup', args: { city: 'Oslo' } },
					],
				},
	);
	t.after(async () => {
		await stub.close();
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	});

	const ran: string[] = [];
	const agent = new Agent(new Scope('test-openai-parallel-tools'), 'agent', {
		systemPrompt: 'test',
		model: { local: { provider: 'openai-api', modelId: 'stub-model', endpoint: stub.url, apiKey: 'sk-test' } },
		tools: (tool) => ({
			lookup: tool({
				description: 'Look up a city',
				parameters: z.object({ city: z.string() }),
				handler: async ({ input }) => {
					ran.push(input.city);
					return `weather in ${input.city}`;
				},
			}),
		}),
	});
	const conversationId = await agent.createConversationId('test-user');
	const result = await agent.stream('weather in Lisbon and Oslo', { conversationId, userId: 'test-user' });
	await result.complete();

	assert.deepStrictEqual([...ran].sort(), ['Lisbon', 'Oslo'], 'both tool calls should run');

	const history = await agent.getConversation(conversationId, { userId: 'test-user' });
	const toolCalls = history.filter((m) => m.role === 'tool-call');
	assert.deepStrictEqual(
		toolCalls.map((m) => m.metadata.toolInput).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
		[{ city: 'Lisbon' }, { city: 'Oslo' }],
		'both tool calls should be saved as tool-call rows',
	);
	assert.strictEqual(history.filter((m) => m.role === 'tool-result').length, 2, 'both tool results should be saved');

	assert.strictEqual(stub.requests.length, 2, 'the model is called once for the tools and once for the answer');
	const followUp = stub.requests[1].messages;
	const assistantCallIds = followUp.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
	assert.deepStrictEqual(
		assistantCallIds.sort(),
		['call_a', 'call_b'],
		'the follow-up request repeats both tool calls',
	);
	const resultIds = followUp.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
	assert.deepStrictEqual(resultIds.sort(), ['call_a', 'call_b'], 'the follow-up request carries both tool results');
});
