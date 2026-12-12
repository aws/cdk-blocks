// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The scaling rules every container-based compute (the ECS `ContainerCompute`,
 * the EKS compute) applies to its `scaling` option: the synth-time checks, and
 * which signals drive scaling when the app names none. Each compute turns the
 * resolved signals into its own scaler (Application Auto Scaling, KEDA).
 *
 * @internal
 */

import type { ContainerScaling, ScalingSignal } from '../../common/compute-capabilities.js';

/** How a compute is named in scaling errors: its kind (`Container compute`) and what an instance is (`task`). */
export interface ScalingSubject {
	/** The compute's construct path. */
	readonly path: string;
	/** The compute kind, capitalized, as errors start with it: `Container compute`, `EKS compute`. */
	readonly kind: string;
	/** One running instance: `task`, `pod`. */
	readonly instance: string;
}

/**
 * Reject instance bounds the platform would refuse at deploy time, so the
 * failure names the compute at synth instead of surfacing minutes into a
 * CloudFormation deploy. `minInstances: 0` is allowed: the compute then scales
 * to zero between jobs.
 *
 * @internal
 */
export function validateScaling({ path, kind }: ScalingSubject, scaling: ContainerScaling): void {
	const { minInstances, maxInstances } = scaling;
	if (!Number.isInteger(minInstances) || minInstances < 0) {
		throw new Error(`${kind} '${path}': scaling.minInstances must be an integer of 0 or more, got: ${minInstances}`);
	}
	if (!Number.isInteger(maxInstances) || maxInstances < 1) {
		throw new Error(`${kind} '${path}': scaling.maxInstances must be an integer of 1 or more, got: ${maxInstances}`);
	}
	if (minInstances > maxInstances) {
		throw new Error(
			`${kind} '${path}': scaling.minInstances (${minInstances}) must not exceed maxInstances (${maxInstances})`,
		);
	}
}

/**
 * `minInstances: 0` is safe only when something wakes the compute and scale-in
 * can see running jobs. Only the compute's queues can start the first instance,
 * so a compute with no queues would never start. Only queue-depth scaling counts
 * in-flight messages, so a CPU or memory policy could scale in to zero under a
 * job that is waiting on I/O. Checked at finalize, once every job has
 * registered its queue.
 *
 * @internal
 */
export function assertSafeScaleToZero(
	{ path, kind, instance }: ScalingSubject,
	cfg: ContainerScaling,
	queueCount: number,
): void {
	if (queueCount === 0) {
		throw new Error(
			`${kind} '${path}': scaling.minInstances is 0, but no AsyncJob or CronJob runs on this ` +
				`compute, so nothing would ever start a ${instance}. Set minInstances to 1 or more, or assign a job to it.`,
		);
	}
	const signals = cfg.strategy === undefined ? [] : Array.isArray(cfg.strategy) ? cfg.strategy : [cfg.strategy];
	const other = signals.find((s) => s.on !== 'queue-depth');
	if (other) {
		throw new Error(
			`${kind} '${path}': scaling.minInstances is 0 with a '${other.on}' scaling strategy, which can ` +
				'scale in to zero while a job is still running. Use the default strategy (omit it) or queue-depth, or ' +
				'set minInstances to 1 or more.',
		);
	}
}

/** The signals that drive a compute's scaling, as {@link resolveScalingSignals} picks them. @internal */
export interface ResolvedScaling {
	readonly signals: readonly ScalingSignal[];
	/**
	 * Whether queue depth may also remove instances. `false` when the compute
	 * serves API traffic too and the default strategy applies: CPU then scales it
	 * in, and an empty queue must not remove instances the API still needs.
	 */
	readonly queueScaleIn: boolean;
}

/**
 * The scaling signals for `cfg`: its `strategy` when set, otherwise a default
 * by workload. A compute that drains queues defaults to queue depth; one that
 * also serves API traffic tracks CPU (the API load) as well, and its queue
 * backlog only adds capacity; any other compute tracks CPU.
 *
 * @internal
 */
export function resolveScalingSignals(
	cfg: ContainerScaling,
	workload: { readonly queueCount: number; readonly servesApi: boolean },
): ResolvedScaling {
	if (cfg.strategy) {
		return { signals: Array.isArray(cfg.strategy) ? cfg.strategy : [cfg.strategy], queueScaleIn: true };
	}
	if (workload.queueCount > 0 && workload.servesApi) {
		return {
			signals: [
				{ on: 'cpu', targetPercent: 65 },
				{ on: 'queue-depth', backlogPerInstance: 100 },
			],
			queueScaleIn: false,
		};
	}
	if (workload.queueCount > 0) return { signals: [{ on: 'queue-depth', backlogPerInstance: 100 }], queueScaleIn: true };
	return { signals: [{ on: 'cpu', targetPercent: 65 }], queueScaleIn: true };
}
