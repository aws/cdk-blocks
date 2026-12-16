// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { BlocksStack, BlocksPresets, registerConfig } from 'aws-cdk-blocks/cdk';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function getSandboxId(projectRoot: string): string {
  const dir = join(projectRoot, '.cdk-blocks-sandbox');
  const file = join(dir, 'sandbox-id.txt');
  if (existsSync(file)) return readFileSync(file, 'utf-8').trim();
  mkdirSync(dir, { recursive: true });
  const id = randomUUID().slice(0, 8);
  writeFileSync(file, id);
  return id;
}

const app = new cdk.App();
const sandboxMode = app.node.tryGetContext('sandboxMode') === 'true';
const projectRoot = app.node.tryGetContext('projectRoot') || process.cwd();
const id = getSandboxId(projectRoot);
const suffix = process.env.BLOCKS_STACK_SUFFIX;

// `bb-test-` keeps the stacks inside the scheduled CI cleanup's sweep
// (cleanup-stacks.yml) and the CI role's E2E prefixes. `bb-test-eks-` keeps them
// apart from compute-smoke's `bb-test-compute-` stacks in the same account and
// VPC. One leg only: API Gateway is the front door (BlocksStack's default).
const stackName = sandboxMode
  ? `bb-test-eks-${id}${suffix ? `-${suffix}` : ''}`
  : `bb-test-eks-prod-${suffix || 'default'}-${id}`;

const vpcId = app.node.tryGetContext('vpcId') || process.env.VPC_TEST_VPC_ID;

if (!vpcId) {
  throw new Error(
    'Missing VPC ID. Set the VPC_TEST_VPC_ID env var or pass -c vpcId=vpc-xxx.\n' +
    'Deploy the persistent test VPC first: cd test-infra && npx cdk deploy BlocksComputeTestVpc',
  );
}

const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION || 'us-east-1' };
const vpcRefStack = new cdk.Stack(app, `${stackName}-vpc-ref`, { env });

export const blocksStack = await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  apiFrontDoor: 'apigateway',
  defaults: {
    ...BlocksPresets.sandbox,
    vpc: {
      // Vpc.fromLookup needs a Stack scope to cache the context lookup, and it
      // must resolve BEFORE this BlocksStack is built, so the lookup lives in a
      // throwaway sibling stack (as in compute-smoke). The EKS cluster and the
      // Lambda computes use this VPC, so the app adds no VPC per run.
      network: ec2.Vpc.fromLookup(vpcRefStack, 'Vpc', { vpcId }),
      // No interface endpoints: the compute test VPC has a NAT gateway, so the
      // pods and functions reach AWS through it. Provisioning them would collide
      // with compute-smoke's private-DNS endpoints in the same VPC (AWS permits
      // one per service per VPC), and an EKS deploy is long enough without them.
      provisionEndpoints: false,
    },
  },
});

// The run's token for the calls that write or read state (see requireRunner in
// index.ts). Only the suite's deploy sets it; other synths (a destroy) leave it
// out, and the backend then accepts none of those calls.
if (process.env.EKS_SMOKE_RUNNER_TOKEN) {
  registerConfig(blocksStack, 'EKS_SMOKE_RUNNER_TOKEN', process.env.EKS_SMOKE_RUNNER_TOKEN);
}

// Tag the whole app, so the vpc-ref stack carries the purpose tag too:
// cleanup-stacks.yml skips any stack without an e2e blocks:purpose tag.
cdk.Tags.of(app).add('blocks:purpose', 'eks-compute-smoke-e2e');
cdk.Tags.of(blocksStack).add('blocks:deploy-mode', sandboxMode ? 'sandbox' : 'production');
