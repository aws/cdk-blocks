// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The runners execute PR code, so pin what they can reach: a service role with
// only the build logs and the GitHub connection, a webhook that takes only this
// repository's workflow jobs, and no privileged mode or VPC.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildCodeBuildRunnerStack, RUNNER_PROJECT_NAME } from './codebuild-runner-stack.js';

const ACCOUNT = '111111111111';
const CONNECTION = `arn:aws:codeconnections:us-east-1:${ACCOUNT}:connection/0a1b2c3d-4e5f-6789-abcd-ef0123456789`;

function synth(allowedActorIds?: string[]) {
  const stack = buildCodeBuildRunnerStack(new cdk.App(), { account: ACCOUNT, connectionArn: CONNECTION, allowedActorIds });
  const template = Template.fromStack(stack);
  const [project] = Object.values(template.findResources('AWS::CodeBuild::Project'));
  assert.ok(project);
  return { template, project };
}

/** Every statement of every policy attached to the runner role. */
function roleStatements(template: Template) {
  const policies = Object.values(template.findResources('AWS::IAM::Policy'));
  return policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
}

describe('BlocksCodeBuildRunners', () => {
  test('the project name matches the runner label the workflows use', () => {
    assert.equal(synth().project.Properties.Name, RUNNER_PROJECT_NAME);
  });

  test('the webhook takes only workflow jobs of this repository', () => {
    const { project } = synth();
    assert.deepEqual(project.Properties.Triggers.FilterGroups, [
      [
        { Type: 'EVENT', Pattern: 'WORKFLOW_JOB_QUEUED' },
        { Type: 'REPOSITORY_NAME', Pattern: '^cdk-blocks$' },
      ],
    ]);
    assert.equal(project.Properties.Source.Location, 'https://github.com/aws/cdk-blocks.git');
  });

  test('allowedActorIds limits the webhook to those GitHub users', () => {
    const [group] = synth(['123', '456']).project.Properties.Triggers.FilterGroups;
    assert.deepEqual(group.at(-1), { Type: 'ACTOR_ACCOUNT_ID', Pattern: '^(123|456)$' });
  });

  test('rejects a login where a user id belongs, and a malformed connection ARN', () => {
    assert.throws(() => synth(['octocat']), /user id/);
    assert.throws(
      () => buildCodeBuildRunnerStack(new cdk.App(), { account: ACCOUNT, connectionArn: 'arn:aws:iam::1:role/x' }),
      /connection ARN/,
    );
  });

  test('uses the GitHub connection, no privileged mode and no VPC', () => {
    const { project } = synth();
    assert.deepEqual(project.Properties.Source.Auth, { Type: 'CODECONNECTIONS', Resource: CONNECTION });
    assert.equal(project.Properties.Environment.PrivilegedMode, false);
    assert.equal(project.Properties.VpcConfig, undefined);
    assert.deepEqual(project.Properties.Cache, { Type: 'NO_CACHE' });
  });

  test('the service role can write its build logs and read the connection, nothing else', () => {
    const statements = roleStatements(synth().template);
    const LOGS = ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'];
    const CONNECTION_ACTIONS = [
      'codeconnections:GetConnection',
      'codeconnections:GetConnectionToken',
      'codestar-connections:GetConnection',
      'codestar-connections:GetConnectionToken',
    ];
    for (const s of statements) {
      assert.equal(s.Effect, 'Allow');
      const actions = [s.Action].flat();
      const resources = JSON.stringify(s.Resource);
      if (s.Sid === 'GitHubConnection') {
        assert.deepEqual(actions, CONNECTION_ACTIONS);
        assert.equal(s.Resource, CONNECTION);
        continue;
      }
      // CDK's own grant names the project's log group by the project, and the
      // explicit one by the log group: both are /aws/codebuild/<project>.
      assert.ok(actions.every((a) => LOGS.includes(a)), `unexpected actions ${actions}`);
      assert.match(resources, /RunnerLogs|log-group:\/aws\/codebuild\/".*RunnerProject/, resources);
    }
    assert.ok(statements.some((s) => s.Sid === 'GitHubConnection'));
  });

  test('only CodeBuild in this account can assume the role', () => {
    const [role] = Object.values(synth().template.findResources('AWS::IAM::Role'));
    assert.deepEqual(role.Properties.AssumeRolePolicyDocument.Statement, [
      {
        Action: 'sts:AssumeRole',
        Effect: 'Allow',
        Principal: { Service: 'codebuild.amazonaws.com' },
        Condition: { StringEquals: { 'aws:SourceAccount': ACCOUNT } },
      },
    ]);
    assert.equal(role.Properties.ManagedPolicyArns, undefined);
  });
});
