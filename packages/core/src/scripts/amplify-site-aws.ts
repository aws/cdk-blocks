// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** The Amplify site deploy's calls (see `amplify-site.ts`), on `@aws-sdk/client-amplifygen3`. */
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
	ListDomainAssociationsForAppCommand,
	ListEnvironmentsCommand,
	ListEnvironmentVariablesCommand,
	PutEnvironmentVariablesCommand,
	UpdateAliasRoutingCommand,
} from '@aws-sdk/client-amplifygen3';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import type { Alias, Deployment, SiteApi } from './amplify-site.js';
import type { DeploymentClientCredentials } from './deployment-target.js';

const notFound = (e: unknown) => (e as { name?: string }).name === 'ResourceNotFoundException';

/** Read every page of a list call. */
async function allPages<T>(page: (token: string | undefined) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
	const out: T[] = [];
	let token: string | undefined;
	do {
		const r = await page(token);
		out.push(...r.items);
		token = r.next;
	} while (token);
	return out;
}

/**
 * The step's calls in one Region, with the credentials CDK deploys with
 * (`deploymentClientCredentials`): CDK prefers environment access keys to
 * `AWS_PROFILE`, and a default SDK client the other way round.
 */
export function amplifySiteApi(region: string, credentials: DeploymentClientCredentials): SiteApi & { destroy(): void } {
	const client = new AmplifyGen3Client({ region, ...credentials });
	let logs: CloudWatchLogsClient | undefined;
	return {
		destroy: () => {
			client.destroy();
			logs?.destroy();
		},
		// Amplify writes each deployment's build log to the app's build log group, one stream per deployment.
		async buildLog(app, deploymentId) {
			logs ??= new CloudWatchLogsClient({ region, ...credentials });
			const r = await logs.send(
				new GetLogEventsCommand({ logGroupName: `/aws/amplifygen3/${app}/build`, logStreamName: deploymentId, startFromHead: false, limit: 40 }),
			);
			// Each line starts with its timestamp (`2026-01-01T00:00:00.000000Z - `): the terminal has its own.
			return (r.events ?? []).map((e) => (e.message ?? '').replace(/^\S+Z - /, '').replace(/\s+$/, ''));
		},
		async listEnvironments(AppName) {
			try {
				return await allPages(async (NextToken) => {
					const r = await client.send(new ListEnvironmentsCommand({ AppName, NextToken }));
					return { items: (r.Environments ?? []).map((e) => e.EnvironmentName ?? '').filter(Boolean), next: r.NextToken };
				});
			} catch (e) {
				if (notFound(e)) return undefined;
				throw e;
			}
		},
		async getEnvironment(AppName, EnvironmentName) {
			try {
				const e = await client.send(new GetEnvironmentCommand({ AppName, EnvironmentName }));
				return { gitTriggers: (e.SourceConfig?.GitSource?.DeploymentTriggerEvents ?? []).map(String), roleArn: e.EnvironmentRoleArn };
			} catch (e) {
				if (notFound(e)) return undefined;
				throw e;
			}
		},
		listDeployments: (AppName, EnvironmentName, newerThan) =>
			allPages(async (NextToken) => {
				const r = await client.send(new ListDeploymentsForEnvironmentCommand({ AppName, EnvironmentName, NextToken }));
				const page = r.Deployments ?? [];
				// Amplify lists an environment's deployments newest first (not documented; seen live on
				// 2026-12-16). Once a page reaches back past `newerThan`, the later
				// pages are older still.
				const done = newerThan ? page.some((d) => (d.CreatedAt?.getTime() ?? 0) <= newerThan.getTime()) : false;
				return {
					next: done ? undefined : r.NextToken,
					items: page.filter((d) => !newerThan || (d.CreatedAt?.getTime() ?? 0) > newerThan.getTime()).map(
						(d): Deployment => ({
							DeploymentId: d.DeploymentId!,
							Status: String(d.Status),
							Description: d.Description,
							DeploymentArn: d.DeploymentArn,
							CreatedAt: d.CreatedAt,
							EndedAt: d.EndedAt,
						}),
					),
				};
			}),
		async getDeployment(AppName, EnvironmentName, DeploymentId) {
			const d = await client.send(new GetDeploymentCommand({ AppName, EnvironmentName, DeploymentId }));
			const steps: Record<string, string> = {};
			for (const [k, v] of Object.entries(d.Steps ?? {})) if (v?.Status) steps[k.toLowerCase()] = String(v.Status);
			return {
				DeploymentId: d.DeploymentId!,
				Status: String(d.Status),
				Description: d.Description,
				DeploymentArn: d.DeploymentArn,
				CreatedAt: d.CreatedAt,
				EndedAt: d.EndedAt,
				DomainName: d.DomainName,
				StatusReason: d.StatusReason,
				StatusReasonCode: d.StatusReasonCode ? String(d.StatusReasonCode) : undefined,
				Steps: steps,
			};
		},
		listAliases: (AppName, EnvironmentName) =>
			allPages(async (NextToken) => {
				const r = await client.send(new ListAliasesCommand({ AppName, EnvironmentName, NextToken }));
				return {
					items: (r.Aliases ?? []).map(
						(a): Alias => ({
							AliasName: a.AliasName!,
							AliasArn: a.AliasArn,
							Type: String(a.Type),
							UpdatedAt: a.UpdatedAt,
							Url: a.Url,
							RoutingConfig: (a.RoutingConfig ?? []).map((c) => ({ DeploymentId: c.DeploymentId!, Weight: c.Weight ?? 0 })),
						}),
					),
					next: r.NextToken,
				};
			}),
		listDomains: (AppName) =>
			allPages(async (NextToken) => {
				const r = await client.send(new ListDomainAssociationsForAppCommand({ AppName, NextToken }));
				return {
					items: (r.DomainAssociations ?? []).map((d) => ({
						domain: d.DomainName ?? '',
						aliasArn: d.Routing && 'alias' in d.Routing ? d.Routing.alias?.AliasArn : undefined,
						status: String(d.DomainStatus),
					})),
					next: r.NextToken,
				};
			}),
		async routeAlias(AppName, EnvironmentName, AliasName, DeploymentId) {
			await client.send(new UpdateAliasRoutingCommand({ AppName, EnvironmentName, AliasName, RoutingConfig: [{ DeploymentId, Weight: 100 }] }));
		},
		async createSourceUpload(Digest) {
			const r = await client.send(new CreateSourceUploadCommand({ ZipUpload: { Digest } }));
			return { SourceUploadId: r.SourceUploadId!, UploadUrl: r.ZipUpload!.UploadUrl! };
		},
		async putUpload(url, body, digest) {
			// The presigned URL signs content-type (it must be application/zip) and the zip's SHA-256.
			const res = await fetch(url, {
				method: 'PUT',
				body: new Uint8Array(body),
				headers: { 'content-type': 'application/zip', 'x-amz-checksum-sha256': digest },
			});
			if (!res.ok) throw new Error(`Uploading the site source failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
		},
		async createDeployment(AppName, EnvironmentName, SourceUploadId, Description, Tags) {
			const r = await client.send(
				new CreateDeploymentCommand({
					AppName,
					EnvironmentName,
					Description,
					Tags,
					SourceConfig: { ManualUploadSource: { SourceUploadId, SourceType: 'SOURCE_CODE' } },
				}),
			);
			return { DeploymentId: r.DeploymentId!, Status: String(r.Status), DeploymentArn: r.DeploymentArn };
		},
		async deleteDeployment(AppName, EnvironmentName, DeploymentId) {
			try {
				await client.send(new DeleteDeploymentCommand({ AppName, EnvironmentName, DeploymentId }));
			} catch (e) {
				if (!notFound(e)) throw e;
			}
		},
		async listVariables(AppName, EnvironmentName) {
			const vars = await allPages(async (NextToken) => {
				const r = await client.send(new ListEnvironmentVariablesCommand({ AppName, EnvironmentName, NextToken }));
				return { items: r.EnvironmentVariables ?? [], next: r.NextToken };
			});
			return Object.fromEntries(vars.map((v) => [v.Key!, v.Value ?? '']));
		},
		async putVariables(AppName, EnvironmentName, vars) {
			await client.send(
				new PutEnvironmentVariablesCommand({
					AppName,
					EnvironmentName,
					EnvironmentVariables: Object.entries(vars).map(([Key, Value]) => ({ Key, Value, Type: 'PLAINTEXT', Scope: 'ALL' })),
				}),
			);
		},
		async deleteVariables(AppName, EnvironmentName, Keys) {
			// One key per call: a key removed by hand (ValidationException) doesn't stop the others.
			const deleted: string[] = [];
			for (const key of Keys) {
				try {
					await client.send(new DeleteEnvironmentVariablesCommand({ AppName, EnvironmentName, Keys: [key] }));
					deleted.push(key);
				} catch (e) {
					// The app or environment may already be gone, or the key was removed meanwhile.
					const name = (e as { name?: string }).name;
					if (name !== 'ResourceNotFoundException' && name !== 'ValidationException') throw e;
				}
			}
			return deleted;
		},
	};
}
