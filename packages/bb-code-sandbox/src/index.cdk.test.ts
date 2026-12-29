// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CDK-side tests for CodeSandbox: one Code Interpreter per sandbox, the network
 * mode follows `network`, the interpreter's own role has no permissions, the
 * app's execution role can use sessions of this interpreter only, and runtime
 * methods throw during synth.
 */
import assert from 'node:assert';
import { test } from 'node:test';
import { type BlocksDefaults, BlocksPresets, DEFAULT_NODE_RUNTIME, Scope } from '@aws-cdk-blocks/core/cdk';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import type { Construct } from 'constructs';
import { CodeSandbox } from './index.cdk.js';

class StubBlocksStack extends cdk.Stack {
	public readonly executionRole: cdk.aws_iam.IRole;
	public readonly id: string;
	public defaults: BlocksDefaults = BlocksPresets.production;
	constructor(scope: Construct, id: string) {
		super(scope, id);
		this.id = id;
		(globalThis as unknown as { CURRENT_BLOCKS_STACK: unknown }).CURRENT_BLOCKS_STACK = this;
		this.executionRole = new cdk.aws_iam.Role(this, 'BlocksRole', {
			assumedBy: new cdk.aws_iam.ServicePrincipal('lambda.amazonaws.com'),
		});
		new cdk.aws_lambda.Function(this, 'StubHandler', {
			runtime: DEFAULT_NODE_RUNTIME,
			handler: 'index.handler',
			code: cdk.aws_lambda.Code.fromInline('exports.handler = async () => {};'),
			role: this.executionRole,
		});
	}
}

function setup(stackId = 'TestStack'): { stack: StubBlocksStack; parent: Scope } {
	const app = new cdk.App();
	const stack = new StubBlocksStack(app, stackId);
	return { stack, parent: new Scope('app') };
}

const RESOURCE = 'AWS::BedrockAgentCore::CodeInterpreterCustom';

test('CDK: provisions one Code Interpreter with no network by default', () => {
	const { stack, parent } = setup();
	new CodeSandbox(parent, 'sandbox');
	const template = Template.fromStack(stack);
	template.resourceCountIs(RESOURCE, 1);
	template.hasResourceProperties(RESOURCE, { NetworkConfiguration: { NetworkMode: 'SANDBOX' } });
});

test("CDK: network 'public' gives the Code Interpreter public network mode", () => {
	const { stack, parent } = setup();
	new CodeSandbox(parent, 'sandbox', { network: 'public' });
	Template.fromStack(stack).hasResourceProperties(RESOURCE, { NetworkConfiguration: { NetworkMode: 'PUBLIC' } });
});

test('CDK: the interpreter name is valid and differs per stack and per scope', () => {
	const names: string[] = [];
	for (const [stackId, id] of [
		['StackA', 'sandbox'],
		['StackB', 'sandbox'],
		['StackA', 'other-sandbox'],
	]) {
		const { stack, parent } = setup(stackId);
		new CodeSandbox(parent, id);
		const resources = Template.fromStack(stack).findResources(RESOURCE);
		const name = Object.values(resources)[0].Properties.Name as string;
		assert.match(name, /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/);
		names.push(name);
	}
	assert.strictEqual(new Set(names).size, 3);
});

test("CDK: the interpreter's own role can only be assumed by AgentCore and has no policy", () => {
	const { stack, parent } = setup();
	new CodeSandbox(parent, 'sandbox');
	const template = Template.fromStack(stack);
	const resources = template.findResources(RESOURCE);
	const roleRef = Object.values(resources)[0].Properties.ExecutionRoleArn['Fn::GetAtt'][0] as string;
	const roles = template.findResources('AWS::IAM::Role');
	const role = roles[roleRef];
	assert.ok(role, 'the interpreter has its own role');
	assert.strictEqual(
		role.Properties.AssumeRolePolicyDocument.Statement[0].Principal.Service,
		'bedrock-agentcore.amazonaws.com',
	);
	assert.strictEqual(role.Properties.Policies, undefined);
	assert.strictEqual(role.Properties.ManagedPolicyArns, undefined);
	// No inline policy resource is attached to that role either.
	for (const policy of Object.values(template.findResources('AWS::IAM::Policy'))) {
		const attached = (policy.Properties.Roles as { Ref: string }[]).map((r) => r.Ref);
		assert.ok(!attached.includes(roleRef), 'no policy is attached to the interpreter role');
	}
});

test("CDK: the app's execution role may use sessions of this interpreter only", () => {
	const { stack, parent } = setup();
	new CodeSandbox(parent, 'sandbox');
	const template = Template.fromStack(stack);
	const interpreterId = Object.keys(template.findResources(RESOURCE))[0];
	template.hasResourceProperties('AWS::IAM::Policy', {
		PolicyDocument: {
			Statement: Match.arrayWith([
				Match.objectLike({
					Action: [
						'bedrock-agentcore:StartCodeInterpreterSession',
						'bedrock-agentcore:InvokeCodeInterpreter',
						'bedrock-agentcore:StopCodeInterpreterSession',
					],
					Resource: { 'Fn::GetAtt': [interpreterId, 'CodeInterpreterArn'] },
				}),
				Match.objectLike({
					Action: 'bedrock-agentcore:GetCodeInterpreterSession',
					Resource: { 'Fn::GetAtt': [interpreterId, 'CodeInterpreterArn'] },
				}),
			]),
		},
		Roles: [{ Ref: Match.stringLikeRegexp('BlocksRole') }],
	});
});

test('CDK: invalid options fail at synth', () => {
	const { parent } = setup();
	assert.throws(() => new CodeSandbox(parent, 'a', { sessionTimeoutMinutes: 0 }), /sessionTimeoutMinutes/);
	assert.throws(() => new CodeSandbox(parent, 'b', { sessionTimeoutMinutes: 481 }), /sessionTimeoutMinutes/);
});

test('CDK: runtime methods throw during synth (synthGuard)', () => {
	const { parent } = setup();
	const sandbox = new CodeSandbox(parent, 'sandbox');
	assert.throws(() => sandbox.open(), /synth/i);
	assert.throws(() => sandbox.attach('x'), /synth/i);
	assert.throws(() => sandbox.withSession(), /synth/i);
	assert.throws(() => sandbox.isolation(), /synth/i);
});

test('CDK: asAgentTools works at synth, and its handlers only at runtime', async () => {
	const { parent } = setup();
	const sandbox = new CodeSandbox(parent, 'sandbox');
	const tools = sandbox.asAgentTools<{ id: string }>({ session: (context) => context.id });
	assert.deepEqual(Object.keys(tools).sort(), ['editFile', 'readFile', 'runCommand', 'writeFile']);
	await assert.rejects(tools.runCommand.handler({ input: { command: 'ls' }, context: { id: 'sess-1' } }), /synth/i);
	assert.throws(() => sandbox.asAgentTools({ session: undefined as never }), /session/);
});
