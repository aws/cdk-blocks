// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Destroy every stack the eks-compute-smoke app synthesizes: the main stack and
 * its vpc-ref lookup stack. Runs the product's own `destroySandbox` (`cdk
 * destroy --all`, the multi-stack sandbox teardown `npm run sandbox:destroy`
 * runs). Run it from the app directory with the same VPC_TEST_VPC_ID and
 * BLOCKS_STACK_SUFFIX as the deploy.
 */
import { destroySandbox } from 'aws-cdk-blocks/scripts';

await destroySandbox(process.argv[2]);
