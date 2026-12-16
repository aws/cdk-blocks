// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from 'node:module';
import type { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';

/** The package with the kubectl and Helm binaries CDK applies manifests with, matching the cluster's Kubernetes version. */
export const KUBECTL_LAYER_PACKAGE = '@aws-cdk/lambda-layer-kubectl-v35';

/**
 * The kubectl Lambda layer class, loaded only when an app creates a Kubernetes
 * compute. The layer package holds about 36 MB of binaries, so it is an optional
 * peer dependency rather than a dependency of every app that installs AWS CDK
 * Blocks. It is a CommonJS package, so a synchronous `require` loads it from a
 * synth-time constructor.
 *
 * @param load - the `require` to load it with; tests pass one that fails.
 */
export function loadKubectlLayer(
	load: (id: string) => unknown = createRequire(import.meta.url),
): typeof KubectlV35Layer {
	try {
		return (load(KUBECTL_LAYER_PACKAGE) as { KubectlV35Layer: typeof KubectlV35Layer }).KubectlV35Layer;
	} catch (e) {
		// Only the layer package itself being absent gets the install hint. A
		// dependency of the layer that fails to load also reports MODULE_NOT_FOUND,
		// but names that dependency, so it keeps its own error.
		const missing =
			(e as { code?: string }).code === 'MODULE_NOT_FOUND' &&
			String((e as Error).message).includes(`'${KUBECTL_LAYER_PACKAGE}'`);
		if (!missing) throw e;
		throw new Error(
			`A 'kubernetes' compute needs the ${KUBECTL_LAYER_PACKAGE} package, which holds the kubectl tool CDK ` +
				`deploys Kubernetes manifests with. Add it to the app: npm install --save-dev ${KUBECTL_LAYER_PACKAGE}`,
			{ cause: e },
		);
	}
}
