// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Lambda entry for `AmplifySiteDeploy`: wires the handler logic
 * (amplify_site_deploy_handler.ts) to the real Amplify and S3 clients.
 * Bundled at build time (scripts/bundle-handlers.mjs) with
 * `@aws-sdk/client-amplifygen3` inlined, since the Lambda runtime's SDK
 * may not include it.
 */
import {
  AmplifyGen3Client,
  CreateDeploymentCommand,
  CreateSourceUploadCommand,
  DeleteDeploymentCommand,
  DeleteEnvironmentVariablesCommand,
  GetDeploymentCommand,
  GetEnvironmentCommand,
  ListAliasesCommand,
  ListDeploymentsForEnvironmentCommand,
  PutEnvironmentVariablesCommand,
  UpdateAliasRoutingCommand,
} from '@aws-sdk/client-amplifygen3';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { isComplete as isCompleteImpl, onEvent as onEventImpl, type SiteDeployApi } from './amplify_site_deploy_handler.js';

const amplify = new AmplifyGen3Client({});
const s3 = new S3Client({});
const cfn = new CloudFormationClient({});

/**
 * How many deployments to read. Amplify keeps the newest 50 successful ones per
 * environment, plus failed and live ones, so this reads them all in practice;
 * the live ones are read directly anyway (getDeployment).
 */
const MAX_DEPLOYMENTS = 1000;

const api: SiteDeployApi = {
  async getEnvironment(AppName, EnvironmentName) {
    try {
      const e = await amplify.send(new GetEnvironmentCommand({ AppName, EnvironmentName }));
      return { gitTriggers: (e.SourceConfig?.GitSource?.DeploymentTriggerEvents ?? []).map(String), roleArn: e.EnvironmentRoleArn ?? '' };
    } catch (e) {
      if ((e as { name?: string }).name === 'ResourceNotFoundException') return undefined;
      throw e;
    }
  },
  async listDeployments(AppName, EnvironmentName) {
    const out = [];
    let NextToken: string | undefined;
    do {
      const r = await amplify.send(new ListDeploymentsForEnvironmentCommand({ AppName, EnvironmentName, NextToken }));
      out.push(...(r.Deployments ?? []).map((d) => ({ DeploymentId: d.DeploymentId!, Status: String(d.Status), Description: d.Description })));
      NextToken = r.NextToken;
    } while (NextToken && out.length < MAX_DEPLOYMENTS);
    return out;
  },
  async getDeployment(AppName, EnvironmentName, DeploymentId) {
    const d = await amplify.send(new GetDeploymentCommand({ AppName, EnvironmentName, DeploymentId }));
    return {
      DeploymentId: d.DeploymentId!,
      Status: String(d.Status),
      Description: d.Description,
      DomainName: d.DomainName,
      DeploymentArn: d.DeploymentArn,
      StatusReason: d.StatusReason,
      StatusReasonCode: d.StatusReasonCode ? String(d.StatusReasonCode) : undefined,
    };
  },
  async listAliases(AppName, EnvironmentName) {
    const r = await amplify.send(new ListAliasesCommand({ AppName, EnvironmentName }));
    return (r.Aliases ?? []).map((a) => ({
      AliasName: a.AliasName!,
      Type: String(a.Type),
      Url: a.Url,
      RoutingConfig: (a.RoutingConfig ?? []).map((c) => ({ DeploymentId: c.DeploymentId!, Weight: c.Weight ?? 0 })),
    }));
  },
  async routeAlias(AppName, EnvironmentName, AliasName, DeploymentId) {
    await amplify.send(new UpdateAliasRoutingCommand({ AppName, EnvironmentName, AliasName, RoutingConfig: [{ DeploymentId, Weight: 100 }] }));
  },
  async getSource(Bucket, Key) {
    const r = await s3.send(new GetObjectCommand({ Bucket, Key }));
    return r.Body!.transformToByteArray();
  },
  async createSourceUpload(Digest) {
    const r = await amplify.send(new CreateSourceUploadCommand({ ZipUpload: { Digest } }));
    return { SourceUploadId: r.SourceUploadId!, UploadUrl: r.ZipUpload!.UploadUrl! };
  },
  async putUpload(url, body, digest) {
    // The presigned URL signs content-type (it must be application/zip) and the zip's SHA-256.
    const res = await fetch(url, {
      method: 'PUT',
      body: Buffer.from(body),
      headers: { 'content-type': 'application/zip', 'x-amz-checksum-sha256': digest },
    });
    if (!res.ok) throw new Error(`Uploading the site source failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  },
  async createDeployment(AppName, EnvironmentName, SourceUploadId, Description, Tags) {
    const r = await amplify.send(
      new CreateDeploymentCommand({
        AppName,
        EnvironmentName,
        Description,
        Tags,
        SourceConfig: { ManualUploadSource: { SourceUploadId, SourceType: 'SOURCE_CODE' } },
      }),
    );
    return { DeploymentId: r.DeploymentId!, Status: String(r.Status) };
  },
  async deleteDeployment(AppName, EnvironmentName, DeploymentId) {
    try {
      await amplify.send(new DeleteDeploymentCommand({ AppName, EnvironmentName, DeploymentId }));
    } catch (e) {
      if ((e as { name?: string }).name !== 'ResourceNotFoundException') throw e;
    }
  },
  async stackStatus(StackName) {
    try {
      return (await cfn.send(new DescribeStacksCommand({ StackName }))).Stacks?.[0]?.StackStatus;
    } catch (e) {
      console.log(`DescribeStacks ${StackName}: ${(e as Error).message}`);
      return undefined;
    }
  },
  async putVariables(AppName, EnvironmentName, vars) {
    await amplify.send(
      new PutEnvironmentVariablesCommand({
        AppName,
        EnvironmentName,
        EnvironmentVariables: Object.entries(vars).map(([Key, Value]) => ({ Key, Value, Type: 'PLAINTEXT', Scope: 'ALL' })),
      }),
    );
  },
  async deleteVariables(AppName, EnvironmentName, Keys) {
    try {
      await amplify.send(new DeleteEnvironmentVariablesCommand({ AppName, EnvironmentName, Keys }));
    } catch (e) {
      // The app may already be gone (its stack was destroyed first), or a key was removed by hand.
      const name = (e as { name?: string }).name;
      if (name !== 'ResourceNotFoundException' && name !== 'ValidationException') throw e;
      console.log(`Deleting variables ${Keys.join(', ')} from ${EnvironmentName}: ${name}, ignored.`);
    }
  },
  log: (line) => console.log(line),
};

export const onEvent = (event: any) => onEventImpl(event, api);
export const isComplete = (event: any) => isCompleteImpl(event, api);
