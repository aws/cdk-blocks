// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ScopeParent } from '@aws-cdk-blocks/core';
import { AgentBase } from './agent.js';
import { FileBucketSnapshotStorage } from './file-bucket-snapshot-storage.js';
import type { AgentConfig, DefaultToolContext } from './types.js';

// `TRunOutput` only types `config.runs` (inferred from `runs.outputSchema`, so `checkOutput` gets a typed value).
export class Agent<TContext = DefaultToolContext, TRunOutput = unknown> extends AgentBase<TContext, TRunOutput> {
	constructor(scope: ScopeParent, id: string, config: AgentConfig<TContext, TRunOutput>) {
		// Canned provider is appended as implicit last fallback for local dev
		const local = config.model?.local;
		const candidates = local ? (Array.isArray(local) ? [...local, { provider: 'canned' as const }] : [local, { provider: 'canned' as const }]) : [{ provider: 'canned' as const }];
		super(scope, id, config, candidates, (bucket) => new FileBucketSnapshotStorage(bucket));
	}
}
