// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Where `npm run deploy` calls the Amplify site deploy (`amplify-site.ts`):
 * the lookup before `cdk deploy`, the site step after it, and the
 * `--site-only` form for a pipeline that runs `cdk deploy` itself.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import type { AmplifySiteSpec } from '../amplify/site-spec.js';
import { amplifySiteApi } from './amplify-site-aws.js';
import { deploySite, lookUpSites, removeSiteVariables, type SiteApi, sitesFromOutputs, sitesInAssembly, writeSiteContext } from './amplify-site.js';
import type { DeploymentClientCredentials } from './deployment-target.js';

/** The CDK Blocks backend's output key (the stack that holds the sites). */
const BACKEND_OUTPUT_KEY = 'ApiUrl';

export interface SiteStepResult {
	/** The URL of the (first) site deployed: its custom domain when it has one. */
	hostingUrl?: string;
	/** `cdk.context.json` now holds a URL or custom domains the stack wasn't synthesized with: deploy the stack again. */
	contextChanged: boolean;
}

/** The step's Amplify calls for a Region, closed by the caller. Injected so tests can fake them. */
export type SiteApiFactory = (region: string) => SiteApi & { destroy(): void };

/** Amplify clients with the credentials CDK deploys with. */
export const siteApis =
	(credentials: DeploymentClientCredentials): SiteApiFactory =>
	(region) =>
		amplifySiteApi(region, credentials);

/** Refuse a site in another account than the credentials': its Amplify calls would go to the wrong account. */
function checkAccount(site: { account?: string; app: string; environment: string }, account: string | undefined): void {
	if (!site.account || !account || !/^\d{12}$/.test(site.account) || site.account === account) return;
	throw new Error(
		`The Amplify site ${site.app} (environment ${site.environment}) is in a stack of account ${site.account}, but npm run deploy runs with credentials ` +
			`for account ${account}. The site deploy calls Amplify with those credentials, so it would deploy to the wrong account: ` +
			`run it with credentials for ${site.account}.`,
	);
}

/**
 * Before `cdk deploy`: look up the URL, custom domains and role of each
 * site's environment. Returns whether `cdk.context.json` changed, in which
 * case the app must be synthesized again.
 */
export async function lookUpBeforeDeploy(
	assemblyDir: string,
	projectRoot: string,
	apis: SiteApiFactory,
	account: string | undefined,
): Promise<boolean> {
	const sites = sitesInAssembly(assemblyDir).map((s) => s.site);
	if (!sites.length) return false;
	for (const site of sites) checkAccount(site, account);
	const open: ReturnType<SiteApiFactory>[] = [];
	try {
		return await lookUpSites(sites, projectRoot, (region) => {
			const api = apis(region);
			open.push(api);
			return api;
		});
	} finally {
		for (const a of open) a.destroy();
	}
}

/** The CDK output directory relative to a site's directory, when it is inside it: never uploaded. */
function outputInside(siteRoot: string, outputDir: string | undefined): string[] {
	if (!outputDir) return [];
	const rel = relative(siteRoot, outputDir);
	return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? [rel.split(sep).join('/')] : [];
}

/** After `cdk deploy`: deploy each site the stack declares. Throws an error whose message is fit for the terminal when one fails. */
export async function runSiteStep(o: {
	projectRoot: string;
	stack: string;
	outputs: Record<string, string>;
	apis: SiteApiFactory;
	/** The account the credentials are for. */
	account?: string;
	/** The CDK output directory (absolute). */
	outputDir?: string;
	log?: (line: string) => void;
	/** For tests. */
	deploy?: typeof deploySite;
}): Promise<SiteStepResult> {
	const log = o.log ?? ((line: string) => console.log(line));
	const sites = sitesFromOutputs(o.outputs);
	let hostingUrl: string | undefined;
	let contextChanged = false;
	for (const spec of sites) {
		checkAccount(spec, o.account);
		log(`\n🌐 Deploying the site to Amplify (app ${spec.app}, environment ${spec.environment}, ${spec.region})...`);
		const api = o.apis(spec.region);
		try {
			const extraExcludes = outputInside(resolve(o.projectRoot, spec.root), o.outputDir);
			const result = await (o.deploy ?? deploySite)(spec, { stack: o.stack, projectRoot: o.projectRoot, api, log, extraExcludes });
			hostingUrl ??= result.domains[0] ?? result.url;
			log(`   Live: ${result.url}${result.domains.length ? ` and ${result.domains.join(', ')}` : ''} (deployment ${result.deploymentId})`);
			if (result.url !== spec.url || result.domains.join(',') !== [...(spec.domains ?? [])].sort().join(',')) {
				writeSiteContext(o.projectRoot, spec.contextKey, { url: result.url, domains: result.domains });
				contextChanged = true;
			}
		} finally {
			api.destroy();
		}
	}
	return { hostingUrl, contextChanged };
}

/** The outputs of a deployed stack, read from CloudFormation with the credentials CDK deploys with. */
export async function deployedStackOutputs(
	stack: string,
	region: string | undefined,
	credentials: DeploymentClientCredentials,
): Promise<Record<string, string>> {
	const client = new CloudFormationClient({ ...(region ? { region } : {}), ...credentials });
	try {
		const r = await client.send(new DescribeStacksCommand({ StackName: stack }));
		return Object.fromEntries((r.Stacks?.[0]?.Outputs ?? []).map((x) => [x.OutputKey ?? '', x.OutputValue ?? '']));
	} finally {
		client.destroy();
	}
}

/**
 * Remove the variables the stack set on environments it no longer deploys a
 * site to (an existing app's site moved to another app or environment, or
 * removed): `previous` are the sites the stack declared before this deploy.
 */
export async function removeDroppedSites(o: {
	previous: AmplifySiteSpec[];
	current: AmplifySiteSpec[];
	stack: string;
	apis: SiteApiFactory;
	log: (line: string) => void;
	warn: (line: string) => void;
}): Promise<void> {
	const id = (s: AmplifySiteSpec) => `${s.region}\0${s.app}\0${s.environment}`;
	const kept = new Set(o.current.map(id));
	for (const site of o.previous.filter((s) => s.manageVariables && !kept.has(id(s)))) {
		const api = o.apis(site.region);
		try {
			await removeSiteVariables(site, o.stack, api, o.log);
		} catch (error) {
			o.warn(
				`⚠️  The stack no longer deploys a site to environment ${site.environment} of ${site.app}, but removing the variables it set there failed: ` +
					`${error instanceof Error ? error.message : String(error)}. Remove them with aws amplifygen3 var.`,
			);
		} finally {
			api.destroy();
		}
	}
}

/** Amplify's quota on environments per app: on the Basic plan, an app has only production and preview. */
const ENVIRONMENT_QUOTA = 'L-591DCE19';

/** What to say when a deploy failed on Amplify's environment quota, or undefined. */
export function amplifyPlanHint(text: string): string | undefined {
	if (!text.includes(ENVIRONMENT_QUOTA) && !/maximum number of environments for this app/i.test(text)) return undefined;
	return (
		"ℹ️  Amplify refused the custom environment: the app's plan allows no more environments (quota L-591DCE19). " +
		'On the Amplify Basic plan an app has only its production and preview environments; a custom environment ' +
		'(BLOCKS_AMPLIFY_ENV other than preview) needs the Amplify Pro plan. Nothing else in the stack was created.'
	);
}

/** The stack group that holds the Blocks backend (`ApiUrl`), else the first. */
export function mainStack(document: string): [string, Record<string, string>] {
	const groups = Object.entries(JSON.parse(document)) as [string, Record<string, string>][];
	return groups.find(([, group]) => group?.[BACKEND_OUTPUT_KEY]) ?? groups[0] ?? ['', {}];
}

/** The steps of `npm run deploy` that {@link deployWithSites} puts in order. */
export interface DeployWithSitesSteps {
	/** One synth and `cdk deploy`; returns the outputs document it wrote. */
	synthAndDeploy(generateClient: boolean): Promise<string>;
	/** The site step after `cdk deploy`. */
	siteStep(stack: string, outputs: Record<string, string>): Promise<SiteStepResult>;
	/** Record the deployed backend in production's local records (outputs, deployed config). */
	record(document: string, stackOutputs: Record<string, string>): void;
	/** Whether this is production's deploy, which owns the local records, rather than another Amplify environment's. */
	primary: boolean;
	/** The sites the stack declared before this deploy, read before it; their variables are removed where the stack no longer deploys. */
	previousSites?: AmplifySiteSpec[];
	removeDropped?(previous: AmplifySiteSpec[], current: AmplifySiteSpec[], stack: string): Promise<void>;
	log(line: string): void;
}

/**
 * The backend deploy, then the Amplify sites. The backend is recorded before
 * the site step, which can fail on its own. On an environment's first deploy
 * its URL is new: the stack is deployed again so the API (and the
 * FileBuckets) trust it, in the same command.
 */
export async function deployWithSites(s: DeployWithSitesSteps): Promise<{ document: string; stack: string; outputs: Record<string, string>; siteUrl?: string }> {
	let document = await s.synthAndDeploy(true);
	let [stack, outputs] = mainStack(document);
	const elsewhere = Object.entries(JSON.parse(document) as Record<string, Record<string, string>>).filter(
		([name, group]) => name !== stack && sitesFromOutputs(group ?? {}).length,
	);
	if (elsewhere.length) {
		throw new Error(
			`The stack ${elsewhere[0][0]} has an AmplifyHosting site, but npm run deploy deploys only the sites in the Blocks backend's stack (${stack}): declare AmplifyHosting in that stack.`,
		);
	}
	if (s.primary) s.record(document, outputs);
	const sites = sitesFromOutputs(outputs);
	let siteUrl: string | undefined;
	if (sites.length) {
		const site = await s.siteStep(stack, outputs);
		siteUrl = site.hostingUrl;
		if (site.contextChanged) {
			s.log('\n🔁 Recorded the site URL in cdk.context.json; deploying the stack again so the API and FileBuckets trust it...');
			document = await s.synthAndDeploy(false);
			[stack, outputs] = mainStack(document);
			if (s.primary) s.record(document, outputs);
		}
	}
	if (s.previousSites?.length && s.removeDropped) await s.removeDropped(s.previousSites, sites, stack);
	return { document, stack, outputs, siteUrl };
}

/** `--site-only` deployed the site, but the deployed stack doesn't trust its URL. */
export class SiteOriginChangedError extends Error {
	override readonly name = 'SiteOriginChangedError';
}

/**
 * `cdk-blocks deploy --site-only`: deploy the Amplify sites of the deployed
 * stack, for a pipeline that runs `cdk deploy` itself. When the site's URL or
 * custom domains aren't what the stack was deployed with (a first deploy, or a
 * checkout without the `cdk.context.json` entry), the API refuses the site:
 * that fails, after recording them, with what to do.
 */
export async function siteOnlyStep(s: {
	stack: string;
	outputs(): Promise<Record<string, string>>;
	siteStep(stack: string, outputs: Record<string, string>): Promise<SiteStepResult>;
}): Promise<{ outputs: Record<string, string>; hostingUrl?: string }> {
	const outputs = await s.outputs();
	if (!sitesFromOutputs(outputs).length) {
		throw new Error(`The stack ${s.stack} declares no Amplify site (AmplifyHosting), or isn't deployed: run npm run deploy first.`);
	}
	const site = await s.siteStep(s.stack, outputs);
	if (site.contextChanged) {
		throw new SiteOriginChangedError(
			`The site is deployed${site.hostingUrl ? ` at ${site.hostingUrl}` : ''}, but the stack ${s.stack} was deployed without its URL or custom domains, ` +
				'so the API refuses its requests. They are now in cdk.context.json: commit that file and run cdk deploy again (npm run deploy does both by itself).',
		);
	}
	return { outputs, hostingUrl: site.hostingUrl };
}
