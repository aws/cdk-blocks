// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ContainerScaling } from '@aws-cdk-blocks/core';

/**
 * Options for constructing an internal `EksCompute`.
 *
 * Customers don't construct an `EksCompute`: `Compute({ type: 'kubernetes' })`
 * (`@aws-cdk-blocks/bb-compute`) builds one from its `size`, `scaling` and
 * `image` options.
 *
 * @internal
 */
export interface EksComputeProps {
	/**
	 * vCPUs each pod requests (and is limited to), for example `0.5`. Also the
	 * vCPU count AsyncJob's `maxConcurrencyPerCPU` multiplies.
	 * @defaultValue 0.5
	 */
	cpu?: number;
	/**
	 * Memory each pod requests (and is limited to), in MiB.
	 * @defaultValue 1024
	 */
	memoryMiB?: number;
	/**
	 * A fixed number of pods. Mutually exclusive with `scaling`.
	 * @defaultValue 1
	 */
	replicas?: number;
	/**
	 * Pod-count bounds and scaling strategy, the same option a container compute
	 * takes (and the same defaults: queue depth for a compute that drains AsyncJob
	 * queues, CPU otherwise). AWS CDK Blocks installs KEDA in the cluster to apply it,
	 * and metrics-server when a CPU or memory signal is used. Mutually exclusive
	 * with `replicas`.
	 *
	 * With KEDA, each queue is its own trigger (`backlogPerInstance` applies to each
	 * queue rather than to their sum), and the pod count follows whichever trigger
	 * asks for the most pods. `minInstances: 0` follows the container compute's
	 * rules: at least one job on the compute and the default or `queue-depth` strategy.
	 */
	scaling?: ContainerScaling;
	/**
	 * The container image to run, used verbatim, as for the container compute's
	 * `image`: it must provide a Node 24 runtime on `PATH`, and should be pinned
	 * by digest. Defaults to the container compute's digest-pinned stock Node image.
	 */
	image?: string;
}
