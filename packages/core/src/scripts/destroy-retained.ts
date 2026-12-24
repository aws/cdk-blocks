// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { profileArg } from './credential-guidance.js';
import { PLAIN_ID } from './failed-create.js';
import { log } from './log.js';

/** A resource CloudFormation keeps when its stack is deleted (`DeletionPolicy: Retain`). */
export interface RetainedResource {
  /** The CloudFormation resource type, for example `AWS::DynamoDB::Table`. */
  type: string;
  /** The logical id in the stack's template, printed in place of a physical id that is not a plain name. */
  logicalId: string;
  /** The physical id: a table or bucket name, a log group name, an ARN for other types. */
  physicalId: string;
  /** The Region the resource lives in, always resolved: a printed command must not fall back to the shell's Region. */
  region: string;
}

/** What {@link listRetainedResources} found, and which stacks it could not read in full. */
export interface RetainedLookup {
  resources: RetainedResource[];
  /** Stacks whose template or resource list could not be read in full, so `resources` may miss some of their resources. */
  unreadable: string[];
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

/** CloudFormation's answer for a stack that is not there. */
const isMissingStack = (error: unknown): boolean =>
  error instanceof Error && error.name === 'ValidationError' && /does not exist/.test(error.message);

/**
 * The resources of `stacks` that CloudFormation will keep when the stack is
 * deleted, read BEFORE the delete from the deployed template and the stack's
 * resource list: after the delete the stack no longer answers those calls.
 * Nested stacks are followed. A stack that does not exist contributes
 * nothing. A read that fails (a throttle, missing permission) costs only the
 * part it covered: the other stacks, the siblings of a nested stack and the
 * pages read before it still count, and the stack is returned in `unreadable`
 * so the message can say the list may be incomplete. This only informs the
 * user, so it never rejects and never stops a destroy.
 */
export async function listRetainedResources(
  stacks: { stackName: string; region: string }[],
  cfnFor: (region: string) => CloudFormationClient,
): Promise<RetainedLookup> {
  const resources: RetainedResource[] = [];
  const unreadable = new Set<string>();
  try {
    const { GetTemplateCommand, ListStackResourcesCommand } = await import('@aws-sdk/client-cloudformation');
    const visit = async (stackName: string, region: string, depth: number, topStack: string): Promise<void> => {
      const cfn = cfnFor(region);
      const fail = (error: unknown): void => {
        if (depth === 0 && isMissingStack(error)) return;
        log.debugError(error);
        unreadable.add(topStack);
      };
      let template: NonNullable<TemplateBody['Resources']>;
      try {
        const body: TemplateBody = JSON.parse(
          (await cfn.send(new GetTemplateCommand({ StackName: stackName, TemplateStage: 'Original' }))).TemplateBody ?? '{}',
        );
        template = body.Resources ?? {};
      } catch (e) {
        fail(e);
        return;
      }
      let nextToken: string | undefined;
      do {
        let page;
        try {
          page = await cfn.send(new ListStackResourcesCommand({ StackName: stackName, NextToken: nextToken }));
        } catch (e) {
          fail(e);
          return;
        }
        for (const summary of page.StackResourceSummaries ?? []) {
          const logicalId = summary.LogicalResourceId;
          const physicalId = summary.PhysicalResourceId;
          const type = summary.ResourceType;
          // A rollback deletes a RetainExceptOnCreate resource: its summary stays, with this status.
          if (!logicalId || !physicalId || !type || summary.ResourceStatus === 'DELETE_COMPLETE') continue;
          const kept = isKeptOnDelete(template[logicalId]?.DeletionPolicy);
          if (type === 'AWS::CloudFormation::Stack' && !kept) {
            if (depth < MAX_NESTING) await visit(physicalId, region, depth + 1, topStack);
          } else if (kept && !isCustomResource(type)) {
            resources.push({ type, logicalId, physicalId, region });
          }
        }
        nextToken = page.NextToken;
      } while (nextToken);
    };
    for (const stack of stacks) await visit(stack.stackName, stack.region, 0, stack.stackName);
  } catch (e) {
    log.debugError(e);
    for (const stack of stacks) unreadable.add(stack.stackName);
  }
  return { resources, unreadable: [...unreadable] };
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
  ` --region ${resource.region}${profile ? ` --profile ${profileArg(profile)}` : ''}`;

/** A by-hand removal: an optional line of guidance, then commands that can be pasted as they are. */
interface RemovalRecipe {
  note?: string;
  commands: string[];
}

/**
 * How to delete `resource` by hand; undefined for a type without a known recipe,
 * and for an id or Region that is not a plain name: a command that deletes data
 * never carries text a shell could read as syntax.
 */
function removalRecipe(resource: RetainedResource, profile: string | undefined): RemovalRecipe | undefined {
  if (!PLAIN_ID.test(resource.physicalId) || !PLAIN_ID.test(resource.region)) return undefined;
  const flags = awsFlags(resource, profile);
  switch (resource.type) {
    case 'AWS::DynamoDB::Table':
      // UpdateTable is asynchronous: a delete issued while the table is UPDATING fails with ResourceInUseException.
      return {
        commands: [
          `aws dynamodb update-table --table-name ${resource.physicalId} --no-deletion-protection-enabled${flags}`,
          `aws dynamodb wait table-exists --table-name ${resource.physicalId}${flags}`,
          `aws dynamodb delete-table --table-name ${resource.physicalId}${flags}`,
        ],
      };
    case 'AWS::S3::Bucket':
      return {
        note: `Empty the bucket first, including every object version (the S3 console's "Empty" does this), then:`,
        commands: [`aws s3api delete-bucket --bucket ${resource.physicalId}${flags}`],
      };
    case 'AWS::Logs::LogGroup':
      return { commands: [`aws logs delete-log-group --log-group-name ${resource.physicalId}${flags}`] };
    case 'AWS::CloudFormation::Stack':
      return {
        note: 'This nested stack was kept with everything in it. Deleting it deletes all of that:',
        commands: [`aws cloudformation delete-stack --stack-name ${resource.physicalId}${flags}`],
      };
    default:
      return undefined;
  }
}

/**
 * The message after a destroy that left resources behind: each one's type and
 * physical id, and how to delete it. Also names the stacks that could not be
 * read in full, so that a short list is not taken for a complete one. Empty
 * when nothing was kept and everything was read. The production preset
 * retains data on purpose (`removalPolicy: RETAIN`, deletion protection), so
 * the destroy says so instead of leaving the user to find the resources by
 * cost or by `aws ... list`.
 */
export function retainedResourcesMessage(lookup: RetainedLookup, stackLabel: string, target: RetainedTarget = {}): string {
  const { resources, unreadable } = lookup;
  const lines: string[] = [];
  if (resources.length > 0) {
    lines.push(
      `\nℹ  Retained: ${stackLabel} deleted, but ${resources.length === 1 ? 'this resource was' : 'these resources were'} kept on purpose ` +
        'and still hold data and incur cost until you delete them:',
    );
    for (const resource of resources) {
      const name = PLAIN_ID.test(resource.physicalId) ? resource.physicalId : `(logical id ${resource.logicalId})`;
      lines.push(`     ${resource.type}  ${name} (${resource.region})`);
    }
    lines.push('   To delete one you no longer need (this cannot be undone):');
    if (target.account && ACCOUNT_ID.test(target.account)) {
      lines.push(
        target.profile
          ? `   These commands act on account ${target.account} through the profile the destroy used.`
          : `   The resources are in account ${target.account}: run these with credentials for that account.`,
      );
    }
    for (const resource of resources) {
      const recipe = removalRecipe(resource, target.profile);
      lines.push(`     ${PLAIN_ID.test(resource.physicalId) ? resource.physicalId : resource.logicalId}:`);
      if (recipe) {
        if (recipe.note) lines.push(`       ${recipe.note}`);
        for (const command of recipe.commands) lines.push(`         ${command}`);
      } else {
        lines.push(`       delete this ${resource.type} in the AWS console, or with the AWS CLI`);
      }
    }
  }
  if (unreadable.length > 0) {
    lines.push(
      `${resources.length > 0 ? '' : '\n'}ℹ  Could not read everything ${unreadable.join(', ')} kept, so the list of retained resources may be incomplete. ` +
        'Check its DELETE_SKIPPED events in the CloudFormation console.',
    );
  }
  return lines.join('\n');
}
