// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ScopeParent } from '@aws-cdk-blocks/core';
import { AgentBase } from './agent.js';
import { FileBucketSnapshotStorage } from './file-bucket-snapshot-storage.js';
import type { SkillCatalog } from './skills.js';
import type { AgentConfig, DefaultToolContext, SkillsConfig } from './types.js';

export class Agent<TContext = DefaultToolContext> extends AgentBase<TContext> {
	constructor(scope: ScopeParent, id: string, config: AgentConfig<TContext>) {
		// Canned provider is appended as implicit last fallback for local dev
		const local = config.model?.local;
		const candidates = local ? (Array.isArray(local) ? [...local, { provider: 'canned' as const }] : [local, { provider: 'canned' as const }]) : [{ provider: 'canned' as const }];
		super(scope, id, config, candidates, (bucket) => new FileBucketSnapshotStorage(bucket));
		// Check the skills when the dev server starts, so a broken skill fails there, as it fails synth.
		if (config.skills) {
			const { skipped } = this.readSkillCatalog(config.skills);
			if (skipped.length) this.log.info('Skill files left out', { files: skipped });
		}
	}

	/** Local dev reads the skills on every turn, so an edit to a skill shows up on the next message. */
	protected override skillCatalogForTurn(skills: SkillsConfig<TContext>): SkillCatalog {
		return this.readSkillCatalog(skills);
	}
}
