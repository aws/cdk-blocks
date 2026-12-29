// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import type { ScopeParent } from '@aws-cdk-blocks/core';
import { BuildingBlockScope, registerConfig, synthGuard } from '@aws-cdk-blocks/core/cdk';
import * as cdk from 'aws-cdk-lib';
import { CodeInterpreterCustom, CodeInterpreterNetworkConfiguration } from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { createAgentTools } from './agent-tools.js';
import type { CodeSandboxAgentTools, CodeSandboxAgentToolsOptions, CodeSandboxOptions } from './types.js';
import { codeInterpreterIdConfigKey, validateSandboxOptions } from './validation.js';
import { BB_NAME } from './version.js';

// ── Public types + errors ────────────────────────────────────────────────────
export { CodeSandboxErrors } from './errors.js';
export type {
	CodeSandboxAgentTool,
	CodeSandboxAgentTools,
	CodeSandboxAgentToolsOptions,
	CodeSandboxNetwork,
	CodeSandboxOptions,
	CodeSandboxSession,
	ExecOptions,
	ExecResult,
	OpenSessionOptions,
	ReadFileToolResult,
	RunCommandToolResult,
	SandboxFile,
	SandboxIsolation,
	WriteFileToolResult,
} from './types.js';

/**
 * A Code Interpreter name for this sandbox: `[a-zA-Z][a-zA-Z0-9_]{0,47}`, unique
 * per account and region. Built from the stack name and `fullId` plus a short
 * hash of both, so two stacks (or two scopes) never collide.
 */
function codeInterpreterName(stackName: string, fullId: string): string {
	const hash = createHash('sha256').update(`${stackName}/${fullId}`).digest('hex').slice(0, 8);
	const readable = fullId
		.replace(/[^A-Za-z0-9]/g, '_')
		.replace(/_+/g, '_')
		.replace(/^_|_$/g, '');
	// 48-character cap, leaving room for `_` and the 8-character hash.
	const prefix = `sbx_${readable}`.slice(0, 48 - 9);
	return `${prefix}_${hash}`;
}

/**
 * The `cdk` export: provisions one Amazon Bedrock AgentCore Code Interpreter for
 * this sandbox and lets the app's shared execution role start, use and stop
 * its sessions.
 *
 * The Code Interpreter gets an execution role with **no permissions**, so code
 * in a session can't call AWS with the app's or any other identity. Its network
 * mode is `SANDBOX` (no network) for `network: 'none'` and `PUBLIC` for
 * `network: 'public'`.
 */
export class CodeSandbox extends BuildingBlockScope {
	/** The underlying Code Interpreter. */
	public readonly codeInterpreter: CodeInterpreterCustom;

	constructor(scope: ScopeParent, id: string, options?: CodeSandboxOptions) {
		super(id, {
			parent: scope,
			bbName: BB_NAME,
			// A VPC-attached compute reaches the AgentCore data plane through its endpoint.
			vpc: { interfaceEndpoints: [ec2.InterfaceVpcEndpointAwsService.BEDROCK_AGENTCORE] },
		});
		validateSandboxOptions(options);

		this.codeInterpreter = new CodeInterpreterCustom(this, 'interpreter', {
			codeInterpreterCustomName: codeInterpreterName(cdk.Stack.of(this).stackName, this.fullId),
			description: 'CDK Blocks CodeSandbox',
			networkConfiguration:
				options?.network === 'public'
					? CodeInterpreterNetworkConfiguration.usingPublicNetwork()
					: CodeInterpreterNetworkConfiguration.usingSandboxNetwork(),
			// No `executionRole`: the construct creates a role that only AgentCore
			// can assume, and this block attaches no policy to it.
		});

		// Start / invoke / stop sessions, plus GetCodeInterpreterSession for attach().
		this.codeInterpreter.grantUse(this.executionRole);
		this.codeInterpreter.grant(this.executionRole, 'bedrock-agentcore:GetCodeInterpreterSession');

		registerConfig(this, codeInterpreterIdConfigKey(this.fullId), this.codeInterpreter.codeInterpreterId);
	}

	// Runtime methods are not available during CDK synth (AGENTS.md rule 4).
	open(..._args: unknown[]): never {
		return synthGuard('CodeSandbox', 'open');
	}
	attach(..._args: unknown[]): never {
		return synthGuard('CodeSandbox', 'attach');
	}
	withSession(..._args: unknown[]): never {
		return synthGuard('CodeSandbox', 'withSession');
	}
	isolation(..._args: unknown[]): never {
		return synthGuard('CodeSandbox', 'isolation');
	}

	/**
	 * Safe at synth: an Agent declares its tools while the app is synthesized. The tools'
	 * handlers call `attach()`, which only works at runtime.
	 */
	asAgentTools<TContext = Record<string, any>>(
		options: CodeSandboxAgentToolsOptions<TContext>,
	): CodeSandboxAgentTools<TContext> {
		return createAgentTools(async (sessionId) => this.attach(sessionId), options);
	}
}
