// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * AWS-runtime entry point for `EksCompute`.
 *
 * At runtime a compute is inert — it *is* the environment the handler already
 * runs in, and its infrastructure was created at synth. So the runtime
 * `EksCompute` constructs (so the import succeeds and any `{ compute }`
 * reference resolves) but provisions nothing and pulls in no CDK. `setEnv` is a
 * no-op — configuration is injected at synth.
 */
import type { ScopeParent } from '@aws-cdk-blocks/core';
import { Scope } from '@aws-cdk-blocks/core';
import type { EksComputeProps } from './types.js';

export type { EksComputeProps } from './types.js';

export class EksCompute extends Scope {
	/**
	 * The compute type, as on the CDK `EksCompute`: a long-running container, so
	 * local dev gives the namespaces on this compute the container request limit.
	 */
	readonly type = 'container' as const;

	constructor(scope: ScopeParent, id: string, _options?: EksComputeProps) {
		super(id, { parent: scope });
	}

	setEnv(_key: string, _value: string): void {}
}
