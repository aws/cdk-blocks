// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Local↔AWS parity for the `skills` option: the local Agent and the deployed Agent
 * refuse the same config at construction, with the same named error.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Scope, isBlocksError } from '@aws-cdk-blocks/core';
import { z } from 'zod';
import { Agent as AwsAgent } from './agent.aws.js';
import { Agent as MockAgent } from './agent.mock.js';
import { AgentErrors } from './errors.js';
import type { AgentConfig } from './types.js';

let n = 0;
const uniqueId = () => `agent-skills-parity-${Date.now()}-${n++}`;

describe('skills — both refuse the same config at construction', () => {
	/** The `name` of the error constructing the Agent threw, or `'ok'`. */
	function construct(Agent: typeof MockAgent | typeof AwsAgent, config: AgentConfig): string {
		try {
			new Agent(new Scope(uniqueId()), 'agent', config);
			return 'ok';
		} catch (err) {
			return err instanceof Error ? err.name : String(err);
		}
	}

	const cases: Array<[string, unknown, string]> = [
		['skills that is not an object', 'skills', AgentErrors.InvalidModelConfig],
		['an empty source list', { source: [] }, AgentErrors.InvalidModelConfig],
		['a select that is not a function', { source: 'skills', select: ['pdf'] }, AgentErrors.InvalidModelConfig],
		['an option this release does not support', { source: 'skills', scripts: true }, AgentErrors.InvalidModelConfig],
	];
	for (const [label, skills, expected] of cases) {
		test(`both refuse ${label}`, () => {
			const config = { systemPrompt: 'test', skills } as unknown as AgentConfig;
			assert.strictEqual(construct(MockAgent, config), expected);
			assert.strictEqual(construct(AwsAgent, config), expected);
		});
	}

	test('both refuse a developer tool named readSkillFile', () => {
		const config: AgentConfig = {
			systemPrompt: 'test',
			skills: { source: 'skills' },
			tools: (tool) => ({ readSkillFile: tool({ description: 'mine', parameters: z.object({}), handler: async () => ({}) }) }),
		};
		// The local Agent checks the tool names before it reads the skills, so the missing folder doesn't matter.
		assert.strictEqual(construct(MockAgent, config), AgentErrors.InvalidModelConfig);
		assert.strictEqual(construct(AwsAgent, config), AgentErrors.InvalidModelConfig);
	});

	test('a deployed Agent whose asset has no skills refuses to read them with a named error', () => {
		const agent = new AwsAgent(new Scope(uniqueId()), 'agent', { systemPrompt: 'test', skills: { source: 'skills' } });
		const read = (agent as unknown as { readSkillCatalog(s: unknown): unknown }).readSkillCatalog.bind(agent);
		assert.throws(() => read({ source: 'skills' }), (err: unknown) => isBlocksError(err, AgentErrors.InvalidSkill));
	});
});
