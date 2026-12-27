// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { startSandbox } from 'aws-cdk-blocks/scripts';

const backendPath = process.argv[2];

// No stale-stack pre-destroy here: in CI it could never match. The stack name carries a random
// id that each fresh checkout regenerates (cdk-blocks/index.cdk.ts) plus a BLOCKS_STACK_SUFFIX
// with the run attempt. Locally, a leftover stack is updated in place by the `cdk deploy --all`
// below; if it is stuck in a failed state, remove it with
// `npx tsx test/sandbox-destroy.ts cdk-blocks/index.cdk.ts`
// (same VPC_TEST_VPC_ID / BLOCKS_STACK_SUFFIX as the deploy).
await startSandbox({ backendPath, deployOnly: true });
