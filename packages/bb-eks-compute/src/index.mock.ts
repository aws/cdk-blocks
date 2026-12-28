// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Local-dev (mock) and types entry point for `EksCompute`.
 *
 * Local dev runs the backend in-process with no cluster, so — as at runtime —
 * there is nothing for a compute to provision or execute. The mock reuses the
 * inert runtime handle: it constructs and its `setEnv` is a no-op.
 */

import { assertNotMockInDeployedEnv } from '@aws-cdk-blocks/core/bb-utils';

// Fail closed if this mock entry loads in a deployed env — see assertNotMockInDeployedEnv.
assertNotMockInDeployedEnv('bb-eks-compute');

export { EksCompute } from './index.aws.js';
export type { EksComputeProps } from './types.js';
