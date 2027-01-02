// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Self-contained CDK provisioning for the Agent BB's AgentCore Runtime.
 *
 * This class owns EVERYTHING AgentCore-specific: the synth-time co-bundle of the app backend,
 * the `Runtime` construct (via `fromCodeAsset` — Node 22 CodeZip, no Docker), the shared role's
 * AgentCore trust + grants, the container env injection, and the grant that lets the app's RPC
 * handler invoke the runtime. It is deliberately kept in one place, with no AgentCore details
 * leaking into the `Agent` CDK constructor or into core, so it can later fold into a per-BB
 * compute abstraction (should one land) without touching call sites — the Agent just constructs
 * it and hands over references to the BBs the loop uses.
 *
 * The loop runs INSIDE this runtime AS the shared CDK Blocks execution role (the same role the Lambda
 * handler runs as), so it inherits every Building Block's grants — including the Realtime publish
 * permissions already granted to the handler, so it streams chunks to the browser via the Realtime
 * BB with no extra grant. The container loads the full app config (via the injected config-bucket
 * location) exactly as the handler does, so it discovers the Realtime callback URL and every other
 * registerConfig() value a tool's BB may need. This class adds to that shared role only what's
 * AgentCore-specific: the `bedrock-agentcore` assume-role trust, Bedrock model access, and the
 * handler's `InvokeAgentRuntime` permission. Inbound auth is IAM (SigV4): the RPC handler
 * invokes with its own credentials; the browser never talks to the runtime directly.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { AgentCoreRuntime as AgentCoreRuntimeVersion, AgentRuntimeArtifact, Runtime } from 'aws-cdk-lib/aws-bedrockagentcore';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { LogRetention } from 'aws-cdk-lib/aws-logs';
import { getBlocksRoot, getConfigLocation, registerConfig, Scope } from '@aws-cdk-blocks/core/cdk';
import { sourceScopedConditions } from '@aws-cdk-blocks/core/cdk/internal';
import type { ScopeParent } from '@aws-cdk-blocks/core';
import { bundleAgentCoreAsset } from './agentcore-bundle.js';

/** References the agent loop needs, handed in by the Agent CDK constructor. */
export interface AgentCoreRuntimeProps {
	/** fullId of the owning Agent — the container looks the Agent up by this (`BB_AGENT_ID`). */
	agentFullId: string;
	/**
	 * Pre-built asset dir to use instead of co-bundling at synth. Set by unit tests and apps
	 * that pre-bundle; when omitted, the backend module is co-bundled from the BlocksStack.
	 */
	agentcoreAssetPath?: string;
}

export class AgentCoreRuntime extends Scope {
	/** The provisioned runtime, or undefined when no backend asset could be resolved (isolated tests). */
	readonly runtime?: Runtime;
	/** The runtime ARN (empty string when not provisioned). */
	readonly runtimeArn: string;

	constructor(scope: ScopeParent, id: string, props: AgentCoreRuntimeProps) {
		super(id, { parent: scope });

		const assetPath = props.agentcoreAssetPath ?? this.buildAsset();
		if (!assetPath) {
			// No backend module discoverable (e.g. an isolated unit test that constructs the
			// Agent without a BlocksStack) — skip provisioning rather than failing synth.
			this.runtimeArn = '';
			return;
		}

		const stack = cdk.Stack.of(this);
		const root = getBlocksRoot(this);

		// Run the loop AS the shared CDK Blocks execution role (`role: this.executionRole`) — the same
		// role the Lambda handler runs as. Because every Building Block grants its runtime permissions
		// to this role (a tool that uses KVStore/tables/etc. grants there too), the AgentCore
		// container inherits them all automatically — no bespoke, under-granted role, and no need to
		// mirror each BB's grants. One shared role that any compute can assume keeps this a drop-in
		// for a future per-BB compute abstraction.
		const role = this.executionRole;

		// Add the agent's shared-role trust + grants ONCE per backend root. Every agent instance would
		// otherwise add the SAME trust / Bedrock / InvokeAgentRuntime statements to the ONE shared
		// role; with several agents in an app that piles up duplicates and overflows the IAM inline-
		// policy size limit (CDK then spills into `OverflowPolicy` managed policies and the role
		// misbehaves). These are identical for every agent — Bedrock models and the runtime-ARN
		// wildcard are stack-scoped — so doing it once covers every agent's container. (Realtime
		// publish, the session bucket, and the conversation/message tables are already granted to the
		// shared role by the Realtime BB's handler wiring and the Agent's FileBucket/KVStore
		// children, so they're not repeated here — the loop inherits them by running as the role.)
		//
		// Keyed on the backend ROOT, not `cdk.Stack.of(this)`: the grants target THIS backend's shared
		// execution role (`this.executionRole`), and two BlocksBackends in one cdk.Stack have distinct
		// roles. A stack-scoped guard would let backend A's flag suppress backend B's grants entirely,
		// leaving B's role with no Bedrock trust/access (a correctness + security regression).
		const SHARED_GRANTS_KEY = Symbol.for('BLOCKS_AGENT_RUNTIME_SHARED_ROLE_GRANTS');
		const rootAny = root as unknown as Record<symbol, boolean | undefined>;
		if (!rootAny[SHARED_GRANTS_KEY]) {
			// The container publishes to Realtime AS this shared role, which already holds the publish
			// grants (the Realtime BB grants postToConnection + the connections table to the handler on
			// the same role) — so no Realtime IAM grant is needed here; it's inherited by running as the role.

			// Trust: let the AgentCore Runtime assume this shared role (it runs AS the role). Added here
			// rather than in core, so the role only trusts `bedrock-agentcore` when an Agent exists.
			// Scope it to this account/region with aws:SourceAccount + aws:SourceArn — AWS's recommended
			// AgentCore Runtime trust policy — so only AgentCore runtimes in THIS account can assume the
			// role (tightens the confused-deputy surface) without breaking assumption. `assumeRolePolicy`
			// exists only on the concrete `Role`; core always creates BlocksRole concretely, so narrow
			// and fail loud if that ever changes.
			if (!(role instanceof Role)) {
				throw new Error(
					'AgentCore Runtime requires the shared AWS CDK Blocks execution role to be a concrete iam.Role to add its assume-role trust',
				);
			}
			role.assumeRolePolicy?.addStatements(
				new PolicyStatement({
					effect: Effect.ALLOW,
					principals: [new ServicePrincipal('bedrock-agentcore.amazonaws.com')],
					actions: ['sts:AssumeRole'],
					conditions: sourceScopedConditions(stack, 'bedrock-agentcore', '*'),
				}),
			);
			// Bedrock model access for the loop (no Building Block grants this, and the loop no longer
			// runs on the handler).
			role.addToPrincipalPolicy(
				new PolicyStatement({
					actions: [
						'bedrock:InvokeModel',
						'bedrock:InvokeModelWithResponseStream',
						'bedrock:GetFoundationModel',
						'bedrock:ListFoundationModels',
						'bedrock:GetInferenceProfile',
					],
					resources: [`arn:${stack.partition}:bedrock:*::foundation-model/*`, `arn:${stack.partition}:bedrock:*:*:inference-profile/*`],
				}),
			);
			// Let the app's RPC handler (also the shared role) invoke the runtimes — stream()/resume()
			// call InvokeAgentRuntime. Scope to a wildcard runtime ARN rather than a specific runtime's
			// ARN: the runtime uses this same shared role as its executionRole, so referencing its ARN
			// here would create a Role→Runtime→Role dependency cycle. (Same wildcard style as Bedrock.)
			role.addToPrincipalPolicy(
				new PolicyStatement({
					actions: ['bedrock-agentcore:InvokeAgentRuntime'],
					resources: [
						`arn:${stack.partition}:bedrock-agentcore:${stack.region}:${stack.account}:runtime/*`,
						`arn:${stack.partition}:bedrock-agentcore:${stack.region}:${stack.account}:runtime/*/*`,
					],
				}),
			);
			rootAny[SHARED_GRANTS_KEY] = true;
		}

		// Inject the config location so the container loads the FULL app config via
		// loadConfigToProcessEnv() — the same config the Lambda handler loads. That's how it gets
		// BLOCKS_RT_CALLBACK_URL (registered by the Realtime BB) plus any other config-backed BB value
		// an agent's tools touch; without it the container runs with empty config and those BBs fail.
		// Idempotent (one config bucket per backend root); IAM to read it is inherited via the shared role.
		const { bucketName: configBucketName, key: configKey } = getConfigLocation(this);

		const runtime = new Runtime(this, 'AgentRuntime', {
			agentRuntimeArtifact: AgentRuntimeArtifact.fromCodeAsset({
				path: assetPath,
				runtime: AgentCoreRuntimeVersion.NODE_22,
				// Launch command, NOT a Lambda file.export handler. Single element = the .js file;
				// the NODE_22 runtime invokes `node` itself. (A leading 'node' element is rejected.)
				entrypoint: ['main.js'],
			}),
			executionRole: role,
			// Inbound auth defaults to IAM (SigV4): the RPC handler invokes with its own creds.
			// The browser never invokes the runtime directly (it subscribes to Realtime).
			environmentVariables: {
				// The Agent's fullId so the container's getAgentInstance(BB_AGENT_ID) matches the
				// Agent the co-bundled backend registers at import.
				BB_AGENT_ID: props.agentFullId,
				// The namespace the container rebuilds fullId (and every derived resource name) from.
				// MUST be the owning stack/backend's canonical root id — the SAME value the Lambda
				// handler and the Lambda compute use (`backendStackName`) — not the raw CFN stack name.
				// They coincide for a top-level BlocksStack, but for a BlocksBackend embedded in a
				// customer stack the handler uses the backend fullId while cdk.Stack.of(this).stackName
				// is the customer stack name; using the latter would make the container derive names from
				// the wrong namespace and miss its own tables/bucket/config.
				BLOCKS_STACK_NAME: this.backendStackName,
				// Config location so the container's loadConfigToProcessEnv() loads the full app config
				// (same as the handler) — this delivers BLOCKS_RT_CALLBACK_URL and every other
				// registerConfig() value a tool's BB may read. IAM to read it is inherited (shared role).
				BLOCKS_CONFIG_BUCKET: configBucketName,
				BLOCKS_CONFIG_KEY: configKey,
			},
		});
		this.runtime = runtime;
		this.runtimeArn = runtime.agentRuntimeArn;

		this.manageApplicationLogGroup(runtime);

		// Expose THIS agent's runtime ARN to the Lambda runtime path so stream() can resolve it at
		// call time. Per-agent (each agent has its own runtime), so it stays outside the shared guard.
		registerConfig(this, `BB_AGENT_${props.agentFullId}_RUNTIME_ARN`, runtime.agentRuntimeArn);
	}

	/**
	 * Give the runtime's application log group the stack's log retention, and delete it with the
	 * stack, like the app handler's log group.
	 *
	 * AgentCore writes the loop's output to `/aws/bedrock-agentcore/runtimes/<runtime id>-DEFAULT`
	 * and creates that group itself, on the runtime's first invocation, outside the stack and with
	 * no expiry, so it outlived `destroy` and kept the loop's error messages indefinitely.
	 *
	 * `LogRetention` rather than a `LogGroup`, as for Realtime's execution logs: on a stack deployed
	 * before this, AgentCore has already created the group, and a `LogGroup` of the same name would
	 * fail the update with "already exists". `LogRetention` creates the group only when it's
	 * missing, then sets its retention; on delete it removes the group.
	 *
	 * Skipped under `defaults.appIdentity`: a shared platform's permissions boundary allows only
	 * writes to `/aws/bedrock-agentcore/runtimes/*` (the names can't carry the app's prefix, so
	 * the platform can't let one app set retention on, or delete, another app's group), and the
	 * synth-time isolation check would reject the delete grant. The platform owns that group's
	 * retention there; an info says so.
	 */
	private manageApplicationLogGroup(runtime: Runtime): void {
		if (this.defaults.appIdentity !== undefined) {
			cdk.Annotations.of(this).addInfoV2(
				'@aws-cdk-blocks/bb-agent:RuntimeLogGroupNotManaged',
				'Under defaults.appIdentity the AgentCore Runtime log group (/aws/bedrock-agentcore/runtimes/<runtime id>-DEFAULT) ' +
					"is not managed by the stack: the shared platform's permissions boundary only lets the app write to it. It keeps " +
					"AgentCore's default retention (never expire) and stays after the stack is deleted unless the platform sets a retention for it.",
			);
			return;
		}
		new LogRetention(this, 'ApplicationLogRetention', {
			logGroupName: runtime.applicationLogGroup.logGroupName,
			retention: this.defaults.logRetention,
			removalPolicy: cdk.RemovalPolicy.DESTROY,
		});
	}

	/**
	 * Co-bundle the app backend + `serve()` into an AgentCore code-asset dir. Returns undefined
	 * when the backend module path can't be discovered (isolated unit tests) — the caller then
	 * skips provisioning rather than failing synth.
	 */
	private buildAsset(): string | undefined {
		const stack = (globalThis as any).CURRENT_BLOCKS_STACK as { backendModulePath?: string } | undefined;
		const backendModulePath = stack?.backendModulePath;
		if (!backendModulePath) return undefined;
		const outDir = join(
			cdk.App.of(this)?.outdir ?? cdk.Stack.of(this).node.tryGetContext('cdk.out') ?? '.cdk-agentcore',
			`agentcore-${this.fullId}`,
		);
		mkdirSync(outDir, { recursive: true });
		return bundleAgentCoreAsset(backendModulePath, outDir);
	}
}
