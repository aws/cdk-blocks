// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { listRetainedResources, retainedResourcesMessage } from './destroy-retained.js';

interface FakeStack {
  template: unknown;
  resources: { LogicalResourceId: string; PhysicalResourceId?: string; ResourceType: string }[];
}

/** A CloudFormation client answering GetTemplate and ListStackResources from `stacks`, by stack name. */
function fakeCfn(stacks: Record<string, FakeStack>): (region: string | undefined) => CloudFormationClient {
  const client = {
    send: async (command: { constructor: { name: string }; input: { StackName: string } }) => {
      const stack = stacks[command.input.StackName];
      if (!stack) throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
      if (command.constructor.name === 'GetTemplateCommand') return { TemplateBody: JSON.stringify(stack.template) };
      return { StackResourceSummaries: stack.resources };
    },
  };
  return () => client as unknown as CloudFormationClient;
}

describe('listRetainedResources', () => {
  it('lists the Retain resources with their physical ids and skips the rest', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: {
          Resources: {
            Todos: { Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'Retain' },
            Fn: { Type: 'AWS::Lambda::Function', DeletionPolicy: 'Delete' },
            Api: { Type: 'AWS::ApiGateway::RestApi' },
          },
        },
        resources: [
          { LogicalResourceId: 'Todos', PhysicalResourceId: 'app-todos', ResourceType: 'AWS::DynamoDB::Table' },
          { LogicalResourceId: 'Fn', PhysicalResourceId: 'app-fn', ResourceType: 'AWS::Lambda::Function' },
          { LogicalResourceId: 'Api', PhysicalResourceId: 'abc123', ResourceType: 'AWS::ApiGateway::RestApi' },
        ],
      },
    });
    const retained = await listRetainedResources([{ stackName: 'app', region: 'us-west-2' }], cfnFor);
    assert.deepStrictEqual(retained, [{ type: 'AWS::DynamoDB::Table', physicalId: 'app-todos', region: 'us-west-2' }]);
  });

  it('follows nested stacks', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: {} },
        resources: [{ LogicalResourceId: 'Nested', PhysicalResourceId: 'arn:nested', ResourceType: 'AWS::CloudFormation::Stack' }],
      },
      'arn:nested': {
        template: { Resources: { Logs: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain' } } },
        resources: [{ LogicalResourceId: 'Logs', PhysicalResourceId: 'logs-bucket', ResourceType: 'AWS::S3::Bucket' }],
      },
    });
    const retained = await listRetainedResources([{ stackName: 'app', region: undefined }], cfnFor);
    assert.deepStrictEqual(retained, [{ type: 'AWS::S3::Bucket', physicalId: 'logs-bucket', region: undefined }]);
  });

  it('returns nothing, without throwing, for a stack it cannot read', async () => {
    assert.deepStrictEqual(await listRetainedResources([{ stackName: 'gone', region: undefined }], fakeCfn({})), []);
  });
});

describe('retainedResourcesMessage', () => {
  it('is empty when nothing was retained', () => {
    assert.strictEqual(retainedResourcesMessage([], 'app'), '');
  });

  it('names each resource and how to delete it', () => {
    const message = retainedResourcesMessage(
      [
        { type: 'AWS::DynamoDB::Table', physicalId: 'app-todos', region: 'us-west-2' },
        { type: 'AWS::S3::Bucket', physicalId: 'app-logs', region: 'us-west-2' },
        { type: 'AWS::Foo::Bar', physicalId: 'foo-1', region: undefined },
      ],
      'app-prod',
    );
    assert.match(message, /Retained: app-prod deleted/);
    assert.match(message, /AWS::DynamoDB::Table {2}app-todos \(us-west-2\)/);
    assert.match(message, /update-table --table-name app-todos --no-deletion-protection-enabled --region us-west-2/);
    // The delete must come after the wait: UpdateTable is asynchronous.
    const lines = message.split('\n').map((line) => line.trim());
    const order = ['update-table', 'wait table-exists', 'delete-table'].map((verb) =>
      lines.findIndex((line) => line.startsWith(`aws dynamodb ${verb} --table-name app-todos`)),
    );
    assert.ok(order.every((index) => index >= 0) && order[0] < order[1] && order[1] < order[2], lines.join('\n'));
    assert.ok(lines.some((line) => line.startsWith('Empty the bucket first')), 'the bucket note is guidance, not a command');
    assert.match(message, /delete-bucket --bucket app-logs --region us-west-2/);
    assert.match(message, /delete this AWS::Foo::Bar in the AWS console/);
  });
});
