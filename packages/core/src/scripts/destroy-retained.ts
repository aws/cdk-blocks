// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { profileArg } from './credential-guidance.js';
import { log } from './log.js';
import type { AssemblyStack } from './sandbox.js';

/** A resource CloudFormation keeps when its stack is deleted (`DeletionPolicy: Retain`). */
export interface RetainedResource {
  /** The CloudFormation resource type, for example `AWS::DynamoDB::Table`. */
  type: string;
  /** The physical id: a table or bucket name, a log group name, an ARN for other types. */
  physicalId: string;
  /** The Region the resource lives in; undefined when the stack's Region is the default one. */
  region: string | undefined;
}

/** The nesting depth {@link listRetainedResources} follows; CDK apps nest a stack one or two levels. */
const MAX_NESTING = 3;

/** The slice of a CloudFormation template this reads. */
interface TemplateBody {
  Resources?: Record<string, { Type?: string; DeletionPolicy?: string }>;
}

/** CloudFormation keeps a resource on a stack delete for both policies; `RetainExceptOnCreate` only differs on a failed create. */
const isKeptOnDelete = (policy: string | undefined): boolean => policy === 'Retain' || policy === 'RetainExceptOnCreate';

/**
 * A custom resource owns no AWS resource of its own: `Hosting` sets `Retain` on its deployment and seed custom
 * resources only so that CloudFormation skips their delete handler, so nothing is left to delete by hand.
 */
const isCustomResource = (type: string): boolean => type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource';

/**
 * The resources of `stacks` that CloudFormation will keep when the stack is
 * deleted, read BEFORE the delete from the deployed template and the stack's
 * resource list: after the delete the stack no longer answers those calls.
 * Nested stacks are followed. A stack that does not exist, or whose template
 * can't be read, contributes nothing: this only informs the user, so it never
 * rejects and never stops a destroy.
 */
export async function listRetainedResources(
  stacks: AssemblyStack[],
  cfnFor: (region: string | undefined) => CloudFormationClient,
): Promise<RetainedResource[]> {
  const retained: RetainedResource[] = [];
  try {
    const { GetTemplateCommand, ListStackResourcesCommand } = await import('@aws-sdk/client-cloudformation');
    const visit = async (stackName: string, region: string | undefined, depth: number): Promise<void> => {
      const cfn = cfnFor(region);
      const template = await cfn.send(new GetTemplateCommand({ StackName: stackName, TemplateStage: 'Original' }));
      const body: TemplateBody = JSON.parse(template.TemplateBody ?? '{}');
      const resources = body.Resources ?? {};
      let nextToken: string | undefined;
      do {
        const page = await cfn.send(new ListStackResourcesCommand({ StackName: stackName, NextToken: nextToken }));
        for (const summary of page.StackResourceSummaries ?? []) {
          const logicalId = summary.LogicalResourceId;
          const physicalId = summary.PhysicalResourceId;
          if (!logicalId || !physicalId) continue;
          if (summary.ResourceType === 'AWS::CloudFormation::Stack') {
            if (depth < MAX_NESTING) await visit(physicalId, region, depth + 1);
          } else if (isKeptOnDelete(resources[logicalId]?.DeletionPolicy) && summary.ResourceType && !isCustomResource(summary.ResourceType)) {
            retained.push({ type: summary.ResourceType, physicalId, region });
          }
        }
        nextToken = page.NextToken;
      } while (nextToken);
    };
    for (const stack of stacks) {
      try {
        await visit(stack.stackName, stack.region, 0);
      } catch (e) {
        log.debugError(e);
      }
    }
  } catch (e) {
    log.debugError(e);
  }
  return retained;
}

/** Where the destroy ran, so that a command pasted into another shell acts on the same account. */
export interface RetainedTarget {
  /** The AWS account the credential check verified. */
  account?: string;
  /** The profile the destroy used, when it used one (see `deploymentClientCredentials`). */
  profile?: string;
}

const ACCOUNT_ID = /^\d{12}$/;

/** The `--region` and `--profile` flags of a printed command. */
const awsFlags = (resource: RetainedResource, profile: string | undefined): string =>
  `${resource.region ? ` --region ${resource.region}` : ''}${profile ? ` --profile ${profileArg(profile)}` : ''}`;

/** A by-hand removal: an optional line of guidance, then commands that can be pasted as they are. */
interface RemovalRecipe {
  note?: string;
  commands: string[];
}

/** How to delete `resource` by hand; undefined for a type without a known recipe. */
function removalRecipe(resource: RetainedResource, profile: string | undefined): RemovalRecipe | undefined {
  const region = awsFlags(resource, profile);
  switch (resource.type) {
    case 'AWS::DynamoDB::Table':
      // UpdateTable is asynchronous: a delete issued while the table is UPDATING fails with ResourceInUseException.
      return {
        commands: [
          `aws dynamodb update-table --table-name ${resource.physicalId} --no-deletion-protection-enabled${region}`,
          `aws dynamodb wait table-exists --table-name ${resource.physicalId}${region}`,
          `aws dynamodb delete-table --table-name ${resource.physicalId}${region}`,
        ],
      };
    case 'AWS::S3::Bucket':
      return {
        note: `Empty the bucket first, including every object version (the S3 console's "Empty" does this), then:`,
        commands: [`aws s3api delete-bucket --bucket ${resource.physicalId}${region}`],
      };
    case 'AWS::Logs::LogGroup':
      return { commands: [`aws logs delete-log-group --log-group-name ${resource.physicalId}${region}`] };
    default:
      return undefined;
  }
}

/**
 * The message after a destroy that left `retained` resources behind: each
 * one's type and physical id, and how to delete it. Empty when nothing was
 * kept. The production preset retains data on purpose (`removalPolicy:
 * RETAIN`, deletion protection), so the destroy says so instead of leaving
 * the user to find them by cost or by `aws ... list`.
 */
export function retainedResourcesMessage(retained: RetainedResource[], stackLabel: string, target: RetainedTarget = {}): string {
  if (retained.length === 0) return '';
  const lines = [
    `\nℹ  Retained: ${stackLabel} deleted, but ${retained.length === 1 ? 'this resource was' : 'these resources were'} kept on purpose ` +
      'and still hold data and incur cost until you delete them:',
  ];
  for (const resource of retained) {
    lines.push(`     ${resource.type}  ${resource.physicalId}${resource.region ? ` (${resource.region})` : ''}`);
  }
  lines.push('   To delete one you no longer need (this cannot be undone):');
  if (target.account && ACCOUNT_ID.test(target.account)) {
    lines.push(
      target.profile
        ? `   These commands act on account ${target.account} through the profile the destroy used.`
        : `   The resources are in account ${target.account}: run these with credentials for that account.`,
    );
  }
  for (const resource of retained) {
    const recipe = removalRecipe(resource, target.profile);
    lines.push(`     ${resource.physicalId}:`);
    if (recipe) {
      if (recipe.note) lines.push(`       ${recipe.note}`);
      for (const command of recipe.commands) lines.push(`         ${command}`);
    } else {
      lines.push(`       delete this ${resource.type} in the AWS console, or with the AWS CLI`);
    }
  }
  return lines.join('\n');
}
