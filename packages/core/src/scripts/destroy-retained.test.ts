// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { type RetainedLookup, type RetainedResource, listRetainedResources, retainedResourcesMessage } from './destroy-retained.js';

interface Summary {
  LogicalResourceId: string;
  PhysicalResourceId?: string;
  ResourceType: string;
  ResourceStatus?: string;
}

interface FakeStack {
  template: unknown;
  /** The pages ListStackResources returns, each reached through the NextToken of the one before. */
  pages: Summary[][];
  /** Reading the template, or the page with this index, throws this error. */
  failTemplate?: Error;
  failPage?: { index: number; error: Error };
}

const throttling = Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });

/** A CloudFormation client answering GetTemplate and ListStackResources from `stacks`, by stack name. */
function fakeCfn(stacks: Record<string, FakeStack>): (region: string) => CloudFormationClient {
  const client = {
    send: async (command: { constructor: { name: string }; input: { StackName: string; NextToken?: string } }) => {
      const stack = stacks[command.input.StackName];
      if (!stack) throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
      if (command.constructor.name === 'GetTemplateCommand') {
        if (stack.failTemplate) throw stack.failTemplate;
        return { TemplateBody: JSON.stringify(stack.template) };
      }
      const index = command.input.NextToken ? Number(command.input.NextToken) : 0;
      if (stack.failPage?.index === index) throw stack.failPage.error;
      return { StackResourceSummaries: stack.pages[index], NextToken: index + 1 < stack.pages.length ? String(index + 1) : undefined };
    },
  };
  return () => client as unknown as CloudFormationClient;
}

const retain = (type: string) => ({ Type: type, DeletionPolicy: 'Retain' });
const summary = (LogicalResourceId: string, ResourceType: string, PhysicalResourceId = LogicalResourceId): Summary => ({
  LogicalResourceId,
  PhysicalResourceId,
  ResourceType,
});
const physicalIds = (lookup: RetainedLookup): string[] => lookup.resources.map((resource) => resource.physicalId);
const app = (region = 'us-west-2') => [{ stackName: 'app', region }];

describe('listRetainedResources', () => {
  it('lists the Retain resources with their physical ids and skips the rest', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: {
          Resources: {
            Todos: retain('AWS::DynamoDB::Table'),
            Fn: { Type: 'AWS::Lambda::Function', DeletionPolicy: 'Delete' },
            Api: { Type: 'AWS::ApiGateway::RestApi' },
          },
        },
        pages: [[summary('Todos', 'AWS::DynamoDB::Table', 'app-todos'), summary('Fn', 'AWS::Lambda::Function'), summary('Api', 'AWS::ApiGateway::RestApi')]],
      },
    });
    assert.deepStrictEqual(await listRetainedResources(app(), cfnFor), {
      resources: [{ type: 'AWS::DynamoDB::Table', logicalId: 'Todos', physicalId: 'app-todos', region: 'us-west-2' }],
      unreadable: [],
    });
  });

  it('follows every page of the resource list', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: { A: retain('AWS::DynamoDB::Table'), B: retain('AWS::DynamoDB::Table'), C: retain('AWS::S3::Bucket') } },
        pages: [[summary('A', 'AWS::DynamoDB::Table')], [summary('B', 'AWS::DynamoDB::Table')], [summary('C', 'AWS::S3::Bucket')]],
      },
    });
    assert.deepStrictEqual(physicalIds(await listRetainedResources(app(), cfnFor)), ['A', 'B', 'C']);
  });

  it('follows nested stacks', async () => {
    const cfnFor = fakeCfn({
      app: { template: { Resources: { Nested: { Type: 'AWS::CloudFormation::Stack' } } }, pages: [[summary('Nested', 'AWS::CloudFormation::Stack', 'arn:nested')]] },
      'arn:nested': { template: { Resources: { Logs: retain('AWS::S3::Bucket') } }, pages: [[summary('Logs', 'AWS::S3::Bucket', 'logs-bucket')]] },
    });
    assert.deepStrictEqual(physicalIds(await listRetainedResources(app(), cfnFor)), ['logs-bucket']);
  });

  it('lists a nested stack that is itself kept, instead of what is inside it', async () => {
    const cfnFor = fakeCfn({
      app: { template: { Resources: { Nested: retain('AWS::CloudFormation::Stack') } }, pages: [[summary('Nested', 'AWS::CloudFormation::Stack', 'arn:nested')]] },
      'arn:nested': {
        template: { Resources: { Fn: { Type: 'AWS::Lambda::Function', DeletionPolicy: 'Delete' } } },
        pages: [[summary('Fn', 'AWS::Lambda::Function')]],
      },
    });
    const lookup = await listRetainedResources(app(), cfnFor);
    assert.deepStrictEqual(lookup.resources.map(({ type, physicalId }) => [type, physicalId]), [['AWS::CloudFormation::Stack', 'arn:nested']]);
  });

  it('skips custom resources that carry Retain only to skip their delete handler', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: { Deploy: retain('Custom::CDKBucketDeployment'), Seed: retain('AWS::CloudFormation::CustomResource'), Todos: retain('AWS::DynamoDB::Table') } },
        pages: [[summary('Deploy', 'Custom::CDKBucketDeployment'), summary('Seed', 'AWS::CloudFormation::CustomResource'), summary('Todos', 'AWS::DynamoDB::Table', 'app-todos')]],
      },
    });
    assert.deepStrictEqual(physicalIds(await listRetainedResources(app(), cfnFor)), ['app-todos']);
  });

  it('also lists a resource with RetainExceptOnCreate', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: { Todos: { Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'RetainExceptOnCreate' } } },
        pages: [[summary('Todos', 'AWS::DynamoDB::Table', 'app-todos')]],
      },
    });
    assert.deepStrictEqual(physicalIds(await listRetainedResources(app(), cfnFor)), ['app-todos']);
  });

  it('skips a resource that a rolled-back create already deleted', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: { Gone: { Type: 'AWS::DynamoDB::Table', DeletionPolicy: 'RetainExceptOnCreate' }, Kept: retain('AWS::DynamoDB::Table') } },
        pages: [[{ ...summary('Gone', 'AWS::DynamoDB::Table', 'app-gone'), ResourceStatus: 'DELETE_COMPLETE' }, summary('Kept', 'AWS::DynamoDB::Table', 'app-kept')]],
      },
    });
    assert.deepStrictEqual(physicalIds(await listRetainedResources(app(), cfnFor)), ['app-kept']);
  });

  it('reads the other stacks when one of them cannot be read', async () => {
    const cfnFor = fakeCfn({
      first: { template: {}, pages: [[]], failTemplate: throttling },
      second: { template: { Resources: { Todos: retain('AWS::DynamoDB::Table') } }, pages: [[summary('Todos', 'AWS::DynamoDB::Table', 'second-todos')]] },
    });
    const lookup = await listRetainedResources(
      [
        { stackName: 'first', region: 'us-west-2' },
        { stackName: 'second', region: 'us-west-2' },
      ],
      cfnFor,
    );
    assert.deepStrictEqual(physicalIds(lookup), ['second-todos']);
    assert.deepStrictEqual(lookup.unreadable, ['first']);
  });

  it('keeps what sits after a nested stack that cannot be read, and says the stack was read in part', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: { A: retain('AWS::DynamoDB::Table'), Nested: { Type: 'AWS::CloudFormation::Stack' }, Z: retain('AWS::DynamoDB::Table') } },
        pages: [[summary('A', 'AWS::DynamoDB::Table', 'tbl-a'), summary('Nested', 'AWS::CloudFormation::Stack', 'arn:nested'), summary('Z', 'AWS::DynamoDB::Table', 'tbl-z')]],
      },
      'arn:nested': { template: {}, pages: [[]], failTemplate: throttling },
    });
    const lookup = await listRetainedResources(app(), cfnFor);
    assert.deepStrictEqual(physicalIds(lookup), ['tbl-a', 'tbl-z']);
    assert.deepStrictEqual(lookup.unreadable, ['app']);
  });

  it('keeps the pages read before a page that cannot be read', async () => {
    const cfnFor = fakeCfn({
      app: {
        template: { Resources: { A: retain('AWS::DynamoDB::Table'), B: retain('AWS::DynamoDB::Table') } },
        pages: [[summary('A', 'AWS::DynamoDB::Table')], [summary('B', 'AWS::DynamoDB::Table')]],
        failPage: { index: 1, error: throttling },
      },
    });
    const lookup = await listRetainedResources(app(), cfnFor);
    assert.deepStrictEqual(physicalIds(lookup), ['A']);
    assert.deepStrictEqual(lookup.unreadable, ['app']);
  });

  it('does not call a stack that does not exist unreadable', async () => {
    assert.deepStrictEqual(await listRetainedResources([{ stackName: 'gone', region: 'us-west-2' }], fakeCfn({})), { resources: [], unreadable: [] });
  });

  it('never throws, and names every stack, when the client cannot be reached at all', async () => {
    const cfnFor = () => {
      throw new Error('no client');
    };
    const lookup = await listRetainedResources([{ stackName: 'app', region: 'us-west-2' }, { stackName: 'monitoring', region: 'us-east-1' }], cfnFor);
    assert.deepStrictEqual(lookup.resources, []);
    assert.deepStrictEqual(lookup.unreadable, ['app', 'monitoring']);
  });
});

describe('retainedResourcesMessage', () => {
  const table: RetainedResource = { type: 'AWS::DynamoDB::Table', logicalId: 'Todos', physicalId: 'app-todos', region: 'us-west-2' };
  const found = (...resources: RetainedResource[]): RetainedLookup => ({ resources, unreadable: [] });

  it('is empty when nothing was retained and everything was read', () => {
    assert.strictEqual(retainedResourcesMessage(found(), 'app'), '');
  });

  it('says the list may be incomplete when a stack could not be read', () => {
    const alone = retainedResourcesMessage({ resources: [], unreadable: ['app-prod'] }, 'app-prod');
    assert.match(alone, /Could not read everything app-prod kept/);
    assert.match(alone, /DELETE_SKIPPED/);
    assert.doesNotMatch(alone, /Retained:/);
    const withResources = retainedResourcesMessage({ resources: [table], unreadable: ['app-prod'] }, 'app-prod');
    assert.match(withResources, /Retained: app-prod deleted/);
    assert.match(withResources, /Could not read everything app-prod kept/);
  });

  it('names the account, and carries the profile the destroy used on every command', () => {
    const withProfile = retainedResourcesMessage(found(table), 'app-prod', { account: '123456789012', profile: 'work' });
    assert.match(withProfile, /account 123456789012 through the profile the destroy used/);
    const commands = withProfile.split('\n').filter((line) => line.trim().startsWith('aws '));
    assert.strictEqual(commands.length, 3);
    for (const command of commands) assert.match(command, / --region us-west-2 --profile work$/);

    const withoutProfile = retainedResourcesMessage(found(table), 'app-prod', { account: '123456789012' });
    assert.match(withoutProfile, /in account 123456789012: run these with credentials for that account/);
    assert.doesNotMatch(withoutProfile, /--profile/);
  });

  it('prints a placeholder for a profile name a shell could interpret', () => {
    const logGroup: RetainedResource = { type: 'AWS::Logs::LogGroup', logicalId: 'Logs', physicalId: 'lg', region: 'us-west-2' };
    const message = retainedResourcesMessage(found(logGroup), 'app-prod', { account: '123456789012', profile: 'a b$(x)' });
    assert.match(message, /--profile <profile>/);
    assert.doesNotMatch(message, /\$\(x\)/);
  });

  it('prints no command for an id a shell could read as syntax, and names the resource by its logical id', () => {
    const odd: RetainedResource = { type: 'AWS::S3::Bucket', logicalId: 'Logs', physicalId: 'b;rm -rf x', region: 'us-west-2' };
    const message = retainedResourcesMessage(found(odd), 'app-prod');
    assert.doesNotMatch(message, /rm -rf/);
    assert.match(message, /\(logical id Logs\)/);
    assert.match(message, /delete this AWS::S3::Bucket in the AWS console/);
  });

  it('names each resource and how to delete it', () => {
    const message = retainedResourcesMessage(
      found(
        table,
        { type: 'AWS::S3::Bucket', logicalId: 'Logs', physicalId: 'app-logs', region: 'us-west-2' },
        { type: 'AWS::CloudFormation::Stack', logicalId: 'Nested', physicalId: 'arn:aws:cloudformation:us-west-2:123456789012:stack/n/1', region: 'us-west-2' },
        { type: 'AWS::Foo::Bar', logicalId: 'Foo', physicalId: 'foo-1', region: 'us-west-2' },
      ),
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
    assert.match(message, /delete-stack --stack-name arn:aws:cloudformation:us-west-2:123456789012:stack\/n\/1 --region us-west-2/);
    assert.match(message, /delete this AWS::Foo::Bar in the AWS console/);
  });
});
