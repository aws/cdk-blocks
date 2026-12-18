// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CodeBuild-hosted GitHub Actions runners for this repo's CI jobs.
 *
 * A job that asks for the `codebuild-<project>-<run id>-<attempt>` label runs
 * on an ephemeral CodeBuild build in this account instead of a runner from the
 * shared GitHub-hosted pool. The workflows only ask for it for the jobs listed
 * in the `CODEBUILD_JOBS` repository variable, and never for a fork PR (see
 * scripts/ci/codebuild-runners.test.mjs).
 *
 * The jobs run PR code, so the runner gets nothing worth taking:
 * - The service role can write the project's build logs and read the GitHub
 *   connection, nothing else. The E2E jobs keep assuming their AWS roles
 *   through GitHub OIDC (github-oidc-stack.ts), as on GitHub-hosted runners.
 * - CodeBuild keeps the GitHub connection's token out of the build: the job
 *   gets the same GITHUB_TOKEN it gets on a GitHub-hosted runner.
 * - Each build is new and ends with its job. No VPC, no privileged mode (no
 *   Docker daemon), no cache shared between builds.
 * - The webhook takes only workflow job events of this repository, and, when
 *   `allowedActorIds` is set, only those that GitHub users with these ids
 *   started. Jobs of other users then never start on CodeBuild, so the
 *   workflows must not send them here (they don't: a fork PR always gets a
 *   GitHub-hosted runner).
 *
 * Deployed by hand from `codebuild-runner-app.ts` (see README), not by CI. This
 * file only builds the stack, so its permissions can be unit tested.
 */

import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import { E2E_REGION, GITHUB_REPO } from './github-oidc-stack.js';

/**
 * The project name, the part of the runner label after `codebuild-`. The
 * workflows ask for `codebuild-cdk-blocks-ci-${{ github.run_id }}-${{ github.run_attempt }}`.
 */
export const RUNNER_PROJECT_NAME = 'cdk-blocks-ci';

export interface CodeBuildRunnerStackProps {
  account: string;
  /**
   * ARN of the CodeConnections (or CodeStar Connections) GitHub connection
   * that can reach this repository. Created once in the console: a connection
   * starts PENDING until someone with access to the GitHub organization
   * installs the AWS Connector for GitHub app for it.
   */
  connectionArn: string;
  /**
   * GitHub user ids whose workflow jobs may start a build. Unset, any job of
   * this repository that asks for the label starts one.
   */
  allowedActorIds?: string[];
}

export function buildCodeBuildRunnerStack(scope: cdk.App, props: CodeBuildRunnerStackProps): cdk.Stack {
  if (!/^arn:aws:(codeconnections|codestar-connections):[a-z0-9-]+:\d{12}:connection\/[\w-]+$/.test(props.connectionArn)) {
    throw new Error(`connectionArn is not a connection ARN: ${props.connectionArn}`);
  }
  for (const id of props.allowedActorIds ?? []) {
    if (!/^\d+$/.test(id)) throw new Error(`allowedActorIds holds a GitHub user id, not a login: ${id}`);
  }

  const stack = new cdk.Stack(scope, 'BlocksCodeBuildRunners', {
    description: `CodeBuild-hosted GitHub Actions runners for ${GITHUB_REPO} CI jobs.`,
    env: { account: props.account, region: E2E_REGION },
  });

  const logGroup = new logs.LogGroup(stack, 'RunnerLogs', {
    logGroupName: `/aws/codebuild/${RUNNER_PROJECT_NAME}`,
    retention: logs.RetentionDays.TWO_WEEKS,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  // Passed to the project, so CDK adds nothing of its own beyond the log
  // group it is given and the report group grant (no reports are created).
  // The connection grant is inline on the role, not in the role's default
  // policy: CodeBuild checks that the service role can use the connection when
  // the project is created, and the project waits for the role but not for its
  // default policy.
  const role = new iam.Role(stack, 'RunnerRole', {
    roleName: 'blocks-codebuild-runner',
    description: `Service role of the ${RUNNER_PROJECT_NAME} CodeBuild runners: build logs and the GitHub connection only`,
    assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com', {
      conditions: { StringEquals: { 'aws:SourceAccount': props.account } },
    }),
    inlinePolicies: {
      GitHubConnection: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            sid: 'GitHubConnection',
            actions: [
              'codeconnections:GetConnection',
              'codeconnections:GetConnectionToken',
              'codestar-connections:GetConnection',
              'codestar-connections:GetConnectionToken',
            ],
            resources: [props.connectionArn],
          }),
        ],
      }),
    },
  });

  const [owner, repo] = GITHUB_REPO.split('/');
  // A repository webhook (the source below) only gets this repository's
  // events. CodeBuild rejects a repository name filter on it: that filter is
  // only for organization and global webhooks.
  let jobs = codebuild.FilterGroup.inEventOf(codebuild.EventAction.WORKFLOW_JOB_QUEUED);
  if (props.allowedActorIds?.length) {
    jobs = jobs.andActorAccountIs(`^(${props.allowedActorIds.join('|')})$`);
  }

  const project = new codebuild.Project(stack, 'RunnerProject', {
    projectName: RUNNER_PROJECT_NAME,
    description: `GitHub Actions runners for ${GITHUB_REPO}. The buildspec is ignored: CodeBuild runs the job.`,
    role,
    source: codebuild.Source.gitHub({
      owner,
      repo,
      webhook: true,
      webhookFilters: [jobs],
      // The job reports its own check run, as on any runner.
      reportBuildStatus: false,
    }),
    environment: {
      // Ubuntu 24.04, as ubuntu-latest. A job can pick a bigger instance with
      // an `instance-size:` label.
      buildImage: codebuild.LinuxBuildImage.STANDARD_8_0,
      computeType: codebuild.ComputeType.MEDIUM,
      privileged: false,
    },
    // The longest job that may run here is limited to 60 minutes in its
    // workflow, so this only stops a runner whose job never ends.
    timeout: cdk.Duration.minutes(90),
    logging: { cloudWatch: { logGroup } },
    // Let the role's own policies stand: CDK would otherwise add
    // logs:* on the default /aws/codebuild/<project> log group and the report
    // group grants.
    grantReportGroupPermissions: false,
  });

  // The connection the project clones nothing with but reads the job from.
  const cfnProject = project.node.defaultChild as codebuild.CfnProject;
  cfnProject.addPropertyOverride('Source.Auth', { Type: 'CODECONNECTIONS', Resource: props.connectionArn });

  new cdk.CfnOutput(stack, 'RunnerLabel', {
    value: `codebuild-${RUNNER_PROJECT_NAME}-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    description: 'runs-on label of a job that runs on these runners',
  });

  return stack;
}
