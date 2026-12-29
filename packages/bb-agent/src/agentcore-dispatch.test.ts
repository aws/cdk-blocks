// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The connections `stream()` uses to start turns on the AgentCore Runtime, through the real SDK client
 * against a real HTTP server: a stubbed `send()` has no sockets to run out of.
 */

import assert from 'node:assert';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { setImmediate as nextLoopTurn } from 'node:timers/promises';
import { Scope } from '@aws-cdk-blocks/core';
import type { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { Agent } from './agent.aws.js';

/** Ends a test whose turn hangs. */
const LIMIT = { timeout: 10_000 };
const ACK = JSON.stringify({ channelId: 'c', status: 'accepted' });

describe('AgentCore dispatch uses a connection per turn', () => {
	let server: Server;
	let respond: (res: ServerResponse) => void;
	/** The turns each connection carried. */
	let turnsOn: Map<Socket, number>;
	let agent: Agent;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		turnsOn = new Map();
		respond = (res) => res.end(ACK);
		server = createServer((req, res) => {
			turnsOn.set(req.socket, (turnsOn.get(req.socket) ?? 0) + 1);
			req.resume().once('end', () => respond(res));
		});
		server.keepAliveTimeout = 0;
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		agent = new Agent(new Scope('test-dispatch'), 'a', { systemPrompt: 'test', inferenceOnly: true });
		const env: Record<string, string> = {
			AWS_REGION: 'us-east-1',
			AWS_ACCESS_KEY_ID: 'AKIDTEST',
			AWS_SECRET_ACCESS_KEY: 'secret',
			AWS_ENDPOINT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			[`BB_AGENT_${agent.fullId}_RUNTIME_ARN`]: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/r',
		};
		// With a profile set, the SDK skips the access keys above.
		savedEnv = Object.fromEntries([...Object.keys(env), 'AWS_PROFILE'].map((key) => [key, process.env[key]]));
		Object.assign(process.env, env);
		delete process.env.AWS_PROFILE;
	});

	afterEach(() => {
		mock.timers.reset();
		server.closeAllConnections();
		server.close();
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const turn = () => agent.stream('hi', { userId: 'u' });
	const internals = () => agent as unknown as { _agentCore: BedrockAgentCoreClient };

	// The SDK allows 50 connections per client.
	test('60 turns in a row all start', LIMIT, async () => {
		for (let i = 0; i < 60; i++) await turn();
	});

	test('120 turns at once all start, each on its own connection', LIMIT, async () => {
		await Promise.all(Array.from({ length: 120 }, turn));
		assert.deepStrictEqual([...turnsOn.values()], Array(120).fill(1));
	});

	test(
		'a turn starts when the service closed the last connection and the process has not read that yet',
		LIMIT,
		async () => {
			await turn();
			await nextLoopTurn();
			// Closing in the same event loop turn as the send leaves the process no chance to read it.
			internals()._agentCore.middlewareStack.add(
				(next) => (args) => {
					for (const socket of turnsOn.keys()) socket.destroy();
					return next(args);
				},
				{ step: 'deserialize', priority: 'low' },
			);
			await turn();
		},
	);

	test(
		'a response body that never ends does not hold up the turn, and its connection is closed after 5 s',
		LIMIT,
		async () => {
			mock.timers.enable({ apis: ['setTimeout'] });
			respond = (res) => res.write(ACK);
			await turn();
			const [socket] = turnsOn.keys();
			const closed = once(socket, 'close');
			mock.timers.tick(5000);
			await closed;
		},
	);

	test('a response body that fails after the turn started does not crash the process', async () => {
		// The SDK wraps a body it checks or decompresses. Unlike an IncomingMessage, such a stream
		// throws its error when nobody listens for it.
		const body = new Readable({ read() {} });
		Object.assign(internals(), { _agentCore: { send: async () => ({ response: body }) } });
		await turn();
		// Not once(): it would listen for the error itself.
		const closed = new Promise((resolve) => body.once('close', resolve));
		body.destroy(new Error('reset'));
		await closed;
	});
});
