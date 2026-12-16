// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ComputeOptions } from '@aws-cdk-blocks/core';
import type { RetentionDays } from 'aws-cdk-lib/aws-logs';

/**
 * Options for the generic {@link Compute} block: the discriminated
 * {@link ComputeOptions} (a required `type` plus that type's own options) with an
 * optional per-compute log-retention override.
 *
 * A `kubernetes` compute has no `logRetention`: its pods log to the cluster's
 * Container Insights log group, which every Kubernetes compute shares and which
 * keeps the stack-wide `defaults.logRetention`.
 */
export type ComputeProps =
	| (Exclude<ComputeOptions, { type: 'kubernetes' }> & {
			/**
			 * CloudWatch Logs retention for this compute's log group. Logs are always
			 * captured; this only bounds how long they're kept. Per-compute override of
			 * the stack-wide `defaults.logRetention`.
			 */
			logRetention?: RetentionDays;
	  })
	| (Extract<ComputeOptions, { type: 'kubernetes' }> & {
			/**
			 * Not available on a `kubernetes` compute: its pods log to the cluster's
			 * shared Container Insights log group, which keeps the stack-wide
			 * `defaults.logRetention`. Declared so code reading `logRetention` from any
			 * `ComputeProps` still compiles; setting it is a type error, and a synth
			 * error from plain JavaScript.
			 */
			logRetention?: never;
	  });
