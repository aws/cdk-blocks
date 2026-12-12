// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Options for constructing an internal `EksCompute`.
 *
 * An `EksCompute` is not part of the customer surface yet: nothing resolves to
 * it, and it is built only by direct construction (tests and the framework).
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
	 * Number of pods. Fixed until scaling lands.
	 * @defaultValue 1
	 */
	replicas?: number;
	/**
	 * The container image to run, used verbatim, as for the container compute's
	 * `image`: it must provide a Node 24 runtime on `PATH`, and should be pinned
	 * by digest. Defaults to the container compute's digest-pinned stock Node image.
	 */
	image?: string;
}
