// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The generic **`Compute`** Building Block — the one compute surface customers
 * use. The customer states the compute `type` explicitly and configures it with
 * that type's options; CDK Blocks maps the type to the AWS service that backs it. The
 * service name never appears in the API.
 *
 * @example
 * ```ts
 * const api    = new Compute(scope, 'api', { type: 'serverless', memory: 512 });
 * const worker = new Compute(scope, 'worker', { type: 'container', size: { vcpu: 1, memory: 2048 } });
 * const pods   = new Compute(scope, 'pods', { type: 'kubernetes', size: { vcpu: 1, memory: 2048 } });
 *
 * const jobs = new AsyncJob(scope, 'jobs', { compute: worker, handler });
 * ```
 */
import type { ComputeType, ScopeParent } from '@aws-cdk-blocks/core';
import type { ComputeBase, ComputeProvider } from '@aws-cdk-blocks/core/cdk/internal';
import { BuildingBlockScope } from '@aws-cdk-blocks/core/cdk';
import { LambdaCompute } from '@aws-cdk-blocks/bb-lambda-compute/cdk';
import { ContainerCompute } from '@aws-cdk-blocks/bb-container-compute/cdk';
import { EksCompute } from '@aws-cdk-blocks/bb-eks-compute/cdk';
import type { ComputeProps } from './types.js';

export type { ComputeProps } from './types.js';

/**
 * A compute defined by an explicit `type`. `Compute` is a Building Block that
 * **owns** the concrete backing compute (`LambdaCompute` for `serverless`,
 * `ContainerCompute` for `container`, `EksCompute` for `kubernetes`) and exposes it via {@link resolve}, so it
 * satisfies {@link ComputeProvider} — a workload given a `Compute` resolves to
 * the real, branded backing the framework wires against. The customer reaches
 * for `Compute`; the backing types are internal.
 *
 * The type parameter `K` is inferred from `props.type`, so
 * `new Compute(scope, id, { type: 'container', … })` is a
 * `ComputeProvider<'container'>` and `{ type: 'serverless', … }` is a
 * `ComputeProvider<'serverless'>`. That kind flows into a workload's options:
 * `AsyncJob` exposes `maxConcurrencyPerCPU` only for a container compute, so
 * passing it with a serverless compute is a compile error (not a silent no-op).
 *
 * Composition (not inheritance): `Compute` is its own `BuildingBlockScope` node
 * and the backing is a child it constructs. Only the backing registers as a
 * compute, so the compute census and finalize steps see exactly one compute per
 * `Compute`.
 */
export class Compute<K extends ComputeType = ComputeType> extends BuildingBlockScope implements ComputeProvider<K> {
	readonly #backing: ComputeBase;

	constructor(scope: ScopeParent, id: string, props: ComputeProps & { type: K }) {
		super(id, { parent: scope, vpc: {} });
		// Narrow against the plain discriminated union: the `& { type: K }` on the
		// public signature (which carries the kind for compute-conditional options)
		// defeats TS's discrimination on `props.type`, so re-bind to `ComputeProps`
		// to recover per-arm field narrowing below.
		const p: ComputeProps = props;
		// The types leave `logRetention` off a `kubernetes` compute; refuse it from
		// plain JavaScript too rather than drop a retention set for compliance.
		if (p.type === 'kubernetes' && Reflect.get(p, 'logRetention') !== undefined) {
			throw new Error(
				`Compute '${this.node.path}': a 'kubernetes' compute has no logRetention. Its pods log to the ` +
					"cluster's Container Insights log group, which keeps the stack-wide defaults.logRetention.",
			);
		}
		this.#backing =
			p.type === 'container'
				? new ContainerCompute(this, 'backing', {
						size: p.size,
						scaling: p.scaling,
						image: p.image,
						logRetention: p.logRetention,
					})
				: p.type === 'kubernetes'
					? // Pods on the backend's EKS Auto Mode cluster. Logs go to the
						// cluster's Container Insights log group, which keeps the stack's
						// `defaults.logRetention`, so this type has no per-compute `logRetention`.
						new EksCompute(this, 'backing', {
							cpu: p.size?.vcpu,
							memoryMiB: p.size?.memory,
							scaling: p.scaling,
							image: p.image,
						})
					: new LambdaCompute(this, 'backing', {
							memory: p.memory,
							maxTimeoutSeconds: p.maxTimeoutSeconds,
							logRetention: p.logRetention,
						});
	}

	/**
	 * Resolve to the concrete backing compute this block owns — the value a
	 * workload wires against. Satisfies {@link ComputeProvider}, interchangeable
	 * with a raw backing (which resolves to itself). The result's `type` is
	 * narrowed to this block's kind `K`.
	 */
	resolve(): ComputeBase & { readonly type: K } {
		return this.#backing as ComputeBase & { readonly type: K };
	}
}
