// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Bedrock resources the agent loop may call, derived at synth from the Agent's deployed
 * model list (`model.deployed`, every fallback candidate). Used by `AgentCoreRuntime` when the Agent
 * sets `scopeModelAccess`, to scope the shared role's Bedrock grant to the configured models instead
 * of every model in every Region (the default).
 *
 * What one Bedrock model id needs (the loop calls `ConverseStream` and, in the health check,
 * `GetInferenceProfile` then `GetFoundationModel`):
 * - **A system-defined inference profile** (`global.…`, `us.…`, `eu.…`, `apac.…`, …): the profile
 *   in the stack's account and Region, plus the foundation model it routes to in every Region
 *   it can route to. A geographic profile routes to the Regions of its geography
 *   (`arn:aws:bedrock:*::foundation-model/<model>`); a global profile is also authorized against the
 *   Region-less `arn:aws:bedrock:::foundation-model/<model>`, which is granted explicitly.
 *   @see https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html
 *   @see https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html
 * - **A foundation model id** (`anthropic.…`, `amazon.nova-pro-v1:0`): that foundation model. The
 *   health check also asks for an inference profile of the same id first, so that profile ARN is
 *   granted too (it can only name an AWS-owned profile).
 * - **An inference-profile or foundation-model ARN**: handled like the id it names.
 *
 * Anything else can't be scoped at synth: a model id that is an unresolved token, an
 * application inference profile (it routes to models chosen when it was created), a
 * provisioned, custom or imported model ARN. Those keep the previous wildcard grant
 * (`foundation-model/*` and `inference-profile/*` in every Region) and are listed in
 * {@link BedrockModelResources.unscoped} so the caller can say so.
 *
 * @internal
 */

import * as cdk from 'aws-cdk-lib';
import type { ModelConfig } from './types.js';

/** What {@link bedrockModelResources} returns. */
export interface BedrockModelResources {
	/** Resource ARNs to grant the Bedrock actions on. Empty when no candidate uses Bedrock. */
	resources: string[];
	/** Model ids (as configured) that couldn't be scoped and fell back to the wildcard. */
	unscoped: string[];
}

/** First segment of a system-defined cross-Region inference profile id (`us.`, `us-gov.`, `global.`, …). */
const PROFILE_ID = /^([a-z]+(?:-[a-z]+)?)\.([a-z0-9-]+\..+)$/;
/** A Bedrock ARN, split into region, account, resource type and resource id. */
const BEDROCK_ARN = /^arn:[^:]+:bedrock:([^:]*):([^:]*):([a-z-]+)\/(.+)$/;

/**
 * The Bedrock resource ARNs the given model candidates need (see the module doc).
 *
 * @param models - the Agent's deployed candidates (`model.deployed`, defaulted), in any order.
 * @param stack - the stack the role lives in (partition, Region and account of the profile ARNs).
 */
export function bedrockModelResources(models: readonly ModelConfig[], stack: cdk.Stack): BedrockModelResources {
	const partition = stack.partition;
	const resources = new Set<string>();
	const unscoped: string[] = [];
	const profileArn = (id: string) =>
		`arn:${partition}:bedrock:${stack.region}:${stack.account}:inference-profile/${id}`;
	const foundationModel = (id: string) => {
		resources.add(`arn:${partition}:bedrock:*::foundation-model/${id}`);
		// Global profiles are also authorized against the Region-less model ARN. `*` above
		// matches an empty Region too, but naming it keeps the grant readable and exact.
		resources.add(`arn:${partition}:bedrock:::foundation-model/${id}`);
	};
	const scopeId = (id: string): boolean => {
		const profile = PROFILE_ID.exec(id);
		if (profile) {
			resources.add(profileArn(id));
			foundationModel(profile[2]);
			return true;
		}
		if (/^[a-z0-9-]+\.[^./:][^/]*$/.test(id)) {
			// A foundation model id. The health check tries GetInferenceProfile on it first.
			resources.add(profileArn(id));
			foundationModel(id);
			return true;
		}
		return false;
	};

	for (const m of models) {
		if (m.provider !== 'bedrock' || m.modelId === undefined) continue;
		const id = m.modelId;
		if (cdk.Token.isUnresolved(id)) {
			unscoped.push(id);
			continue;
		}
		const arn = BEDROCK_ARN.exec(id);
		if (arn) {
			const [, , , type, resourceId] = arn;
			const profile = type === 'inference-profile' ? PROFILE_ID.exec(resourceId) : null;
			if (profile) {
				resources.add(id);
				foundationModel(profile[2]);
				continue;
			}
			if (type === 'foundation-model') {
				resources.add(id);
				continue;
			}
			unscoped.push(id);
			continue;
		}
		if (!scopeId(id)) unscoped.push(id);
	}

	if (unscoped.length > 0) {
		resources.add(`arn:${partition}:bedrock:*::foundation-model/*`);
		resources.add(`arn:${partition}:bedrock:*:*:inference-profile/*`);
	}
	return { resources: [...resources], unscoped };
}
