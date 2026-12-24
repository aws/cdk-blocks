// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CDK app for the CodeBuild-hosted GitHub Actions runners. Deployed by hand,
 * once (not by CI), with credentials for the account that runs them:
 *
 *   RUNNER_ACCOUNT_ID=<account-id> RUNNER_CONNECTION_ARN=<connection-arn> npm run deploy:runners
 *
 * Optionally RUNNER_ALLOWED_ACTOR_IDS=<id>,<id>,... to start builds only for
 * jobs those GitHub users started. See README.md.
 */

import * as cdk from 'aws-cdk-lib';
import { buildCodeBuildRunnerStack } from './codebuild-runner-stack.js';

// Refuse to synthesize unless the caller names the account and the active
// credentials match it, so the runners can't land in another account by mistake.
const expectedAccount = process.env.RUNNER_ACCOUNT_ID;
if (!expectedAccount) {
  throw new Error('Set RUNNER_ACCOUNT_ID to the account that runs the CodeBuild runners.');
}
if (process.env.CDK_DEFAULT_ACCOUNT !== expectedAccount) {
  throw new Error(
    `Credentials are for account ${process.env.CDK_DEFAULT_ACCOUNT}, expected ${expectedAccount}. Refusing to deploy.`,
  );
}
const connectionArn = process.env.RUNNER_CONNECTION_ARN;
if (!connectionArn) {
  throw new Error('Set RUNNER_CONNECTION_ARN to the GitHub connection the runners use.');
}

const app = new cdk.App();
buildCodeBuildRunnerStack(app, {
  account: expectedAccount,
  connectionArn,
  allowedActorIds: process.env.RUNNER_ALLOWED_ACTOR_IDS?.split(',')
    .map((id) => id.trim())
    .filter(Boolean),
});
app.synth();
