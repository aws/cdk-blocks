// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Where `npm run deploy` calls the Amplify site deploy (`amplify-site.ts`):
 * the lookup before `cdk deploy`, the site step after it, and the
 * `--site-only` form for a pipeline that runs `cdk deploy` itself.
 *
 * A change that would delete the stack's Amplify app (with the environments
 * other stacks own in it) is refused before `cdk deploy`, from the deployed
 * stack's outputs. When they can't be read, the deploy (and `npm run destroy`)
 * fails closed if anything says the stack may own an Amplify app: the code,
 * the local production outputs record, a production entry in
 * `cdk.context.json`, or the deployed template, read with the deploy's
 * credentials or the CDK deploy role (by destroy only for a stack in the
 * verified account, where it makes its own AWS calls). One case is left: none
 * of those exists locally (a fresh checkout without a committed
 * `cdk.context.json`) and every read is denied, or, for destroy, the stack is
 * in another account. Then the stack is treated as a plain `Hosting` or API-only
 * stack, which must keep deploying and destroying with such credentials. Commit
 * `cdk.context.json` to close it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import type { AmplifySiteMetadata, AmplifySiteSpec } from '../amplify/site-spec.js';
import { amplifySiteApi } from './amplify-site-aws.js';
import { deploySite, leftoverVariables, lookUpSites, removeSiteVariables, type SiteApi, sitesFromOutputs, sitesInAssembly, writeSiteContext } from './amplify-site.js';
import type { DeploymentClientCredentials } from './deployment-target.js';
import { OUTPUTS_FILE } from './deploy-outputs.js';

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

/**
 * Refuse a site whose stack pins an account (`env.account`) other than the
 * credentials', or when the credentials' account couldn't be verified: its
 * Amplify calls would go to the wrong account. A stack without a pinned account
 * deploys to the credentials' own, so there is nothing to compare.
 */
function checkAccount(site: { account?: string; app: string; environment: string }, account: string | undefined, pinned: boolean): void {
	if (!pinned || !site.account || !/^\d{12}$/.test(site.account) || site.account === account) return;
	const where = `The Amplify site ${site.app} (environment ${site.environment}) is in a stack of account ${site.account}`;
	if (!account) {
		throw new Error(
			`${where}, but the account of the credentials npm run deploy runs with couldn't be verified (sts:GetCallerIdentity). The site deploy calls ` +
				`Amplify with those credentials, so it could deploy to the wrong account: check the credentials, then run it again.`,
		);
	}
	throw new Error(
		`${where}, but npm run deploy runs with credentials ` +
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
	/** The sites the deployed stack declares (its outputs), to refuse a change that would delete its app. */
	deployed: AmplifySiteSpec[] = [],
): Promise<boolean> {
	const sites = sitesInAssembly(assemblyDir).map((s) => s.site);
	// Before anything else: a template with no site at all can still delete the deployed app.
	const renamed = appRenameRefusal(deployed, sites);
	if (renamed) throw new Error(renamed);
	if (!sites.length) return false;
	for (const site of sites) checkAccount(site, account, site.accountPinned === true);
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

/**
 * Why the deploy must not go ahead because it would delete the Amplify app the
 * stack owns, or undefined. The deployed stack owns its app (a production site,
 * not an existing app, not kept) and the new template doesn't declare that same
 * app any more: a new `appName` replaces it, and removing `AmplifyHosting`,
 * switching it to `existingApp` or to another `environment` removes it. Either
 * way CloudFormation deletes the app with its site, its preview environment and
 * every custom environment, which other stacks own. Exported for tests.
 */
export function appRenameRefusal(deployed: AmplifySiteSpec[], next: AmplifySiteMetadata[]): string | undefined {
	const how = 'destroy the other environments\' stacks (BLOCKS_AMPLIFY_ENV=<name> npm run destroy), then npm run destroy, then deploy the new template';
	for (const old of deployed.filter((s) => s.environment === 'production' && !s.existingApp && !s.kept)) {
		const same = next.find((s) => s.environment === 'production' && s.region === old.region && !s.existingApp && s.app === old.app);
		if (same) continue;
		const renamed = next.find((s) => s.environment === 'production' && s.region === old.region && !s.existingApp);
		const moved = next.find((s) => s.environment === 'production' && !s.existingApp && s.app === old.app && s.region !== old.region);
		const change = renamed
			? `appName is now ${renamed.app}. That replaces the app`
			: moved
				? `the template now puts it in ${moved.region} instead of ${old.region}. That creates a new app there and removes this one from the stack`
				: next.some((s) => s.app === old.app)
				? `the template no longer declares it as the stack's own production app (existingApp, or another environment). That removes it from the stack`
				: 'the template no longer declares it (no AmplifyHosting for it). That removes it from the stack';
		return (
			`The stack owns the Amplify app ${old.app}, and ${change}: the deploy would delete ${old.app} with its site and its preview and custom environments, ` +
			`which other stacks own. Nothing was deployed. Put it back as it was, or, to change it: ${how}.`
		);
	}
	return undefined;
}

/** One site that the stack owns as its production app: a production site, not an existing app, not kept. */
const ownsProduction = (s: { environment: string; existingApp: boolean; kept?: boolean }) =>
	s.environment === 'production' && !s.existingApp && !s.kept;

/**
 * Whether the stack may own an Amplify production app, from signals that
 * survive removing `AmplifyHosting` from the code: the code itself (its CDK
 * entry or the synthesized assembly), the outputs the last production deploy
 * recorded (`OUTPUTS_FILE.production`, with an `AmplifySite` output), and a
 * production entry the deploy wrote in `cdk.context.json`. A plain `Hosting` or
 * API-only app has none of them. Used where a failed read must fail closed for
 * an Amplify app only. Exported for tests.
 */
export function mayOwnAmplifyApp(o: {
	projectRoot: string;
	/** The stack's site metadata in the synthesized assembly. */
	assemblySites?: AmplifySiteMetadata[];
	/** The CDK entry's source. */
	cdkSource?: string;
}): boolean {
	if (o.assemblySites?.some(ownsProduction)) return true;
	if (o.cdkSource && /\bAmplifyHosting\b/.test(stripComments(o.cdkSource))) return true;
	const read = (file: string): unknown => {
		const path = join(o.projectRoot, file);
		if (!existsSync(path)) return undefined;
		try {
			return JSON.parse(readFileSync(path, 'utf-8'));
		} catch {
			// Unreadable: say it may, rather than guess that it doesn't.
			return true;
		}
	};
	const outputs = read(OUTPUTS_FILE.production);
	if (outputs === true) return true;
	if (outputs && typeof outputs === 'object') {
		for (const group of Object.values(outputs as Record<string, Record<string, string>>)) {
			try {
				if (sitesFromOutputs(group ?? {}).some(ownsProduction)) return true;
			} catch {
				return true;
			}
		}
	}
	const context = read('cdk.context.json');
	if (context === true) return true;
	return !!context && typeof context === 'object' && Object.keys(context).some((k) => /^cdk-blocks:amplify:.+:production$/.test(k));
}

/** Remove `//` and `/* *\/` comments, keeping string literals (as AmplifyHosting's `rewritesApi` does). */
function stripComments(text: string): string {
	return text.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str) => str ?? '');
}

/**
 * The production apps `cdk.context.json` records (`cdk-blocks:amplify:<account>:<region>:<app>:production`),
 * in `account` when given: the app names the destroy can ask Amplify about once the code is gone. Exported for tests.
 */
export function contextProductionApps(projectRoot: string, account?: string): { app: string; region: string }[] {
	const path = join(projectRoot, 'cdk.context.json');
	if (!existsSync(path)) return [];
	let context: unknown;
	try {
		context = JSON.parse(readFileSync(path, 'utf-8'));
	} catch {
		return [];
	}
	if (!context || typeof context !== 'object') return [];
	return Object.keys(context).flatMap((k) => {
		const m = /^cdk-blocks:amplify:([^:]+):([^:]+):(.+):production$/.exec(k);
		return m && (!account || m[1] === account) ? [{ app: m[3], region: m[2] }] : [];
	});
}

/**
 * The names of the Amplify apps (`AppName` of each `AWS::AmplifyGen3::App`) in
 * the deployed stack's template, from the first reader that can read it, or
 * undefined when none can. Exported for tests.
 */
export async function deployedTemplateApps(readTemplate: Array<() => Promise<string>>, sleep?: (ms: number) => Promise<void>): Promise<string[] | undefined> {
	for (const read of readTemplate) {
		try {
			const template = JSON.parse(await retryOnThrottle(read, sleep)) as { Resources?: Record<string, { Type?: string; Properties?: { AppName?: unknown } }> };
			return Object.values(template.Resources ?? {})
				.filter((r) => r.Type === 'AWS::AmplifyGen3::App' && typeof r.Properties?.AppName === 'string')
				.map((r) => r.Properties?.AppName as string);
		} catch {
			// The next way to read it, or undetermined.
		}
	}
	return undefined;
}

/** The template's resource that makes a stack own an Amplify app. */
const APP_RESOURCE = /"Type"\s*:\s*"AWS::AmplifyGen3::App"/;

/**
 * Whether the deployed stack's template declares an Amplify app, for when its
 * outputs couldn't be read and no local record says: read with the deploy's
 * credentials, else through the CDK deploy role of the stack's account, as
 * `cdk deploy` does. Undefined when neither can read it. Exported for tests.
 */
export async function deployedTemplateOwnsApp(
	readTemplate: Array<() => Promise<string>>,
	sleep?: (ms: number) => Promise<void>,
): Promise<boolean | undefined> {
	for (const read of readTemplate) {
		try {
			return APP_RESOURCE.test(await retryOnThrottle(read, sleep));
		} catch {
			// The next way to read it, or undetermined.
		}
	}
	return undefined;
}

/**
 * The account to read the deployed stack in through its CDK deploy role: the
 * stack's pinned account when the credentials aren't verified for it (the
 * credentials would read their own account, where the stack "does not exist").
 * Undefined when the credentials' own read is the right one. Exported for tests.
 */
export function otherStackAccount(stack: { account?: string } | undefined, verified: string | undefined): string | undefined {
	return stack?.account && stack.account !== verified ? stack.account : undefined;
}

/** Credentials of the CDK deploy role in `account`, assumed with the deploy's credentials, as `cdk deploy` does. */
export async function deployRoleCredentials(o: {
	account: string;
	region: string;
	credentials: DeploymentClientCredentials;
	partition?: string;
	qualifier?: string;
}): Promise<DeploymentClientCredentials> {
	const roleArn = `arn:${o.partition ?? 'aws'}:iam::${o.account}:role/cdk-${o.qualifier ?? 'hnb659fds'}-deploy-role-${o.account}-${o.region}`;
	const { STSClient, AssumeRoleCommand } = await import('@aws-sdk/client-sts');
	const sts = new STSClient({ region: o.region, ...o.credentials });
	try {
		const c = (await sts.send(new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: 'cdk-blocks-amplify-check' }))).Credentials;
		if (!c?.AccessKeyId || !c.SecretAccessKey) throw new Error('no credentials');
		return { credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken } };
	} finally {
		sts.destroy();
	}
}

/**
 * The ways to read a deployed stack's template: the deploy's credentials, then
 * the CDK deploy role. With `deployRoleOnly` (a stack pinned to another account
 * than the credentials'), only the role: the credentials would read their own account.
 */
export function templateReaders(o: {
	stack: string;
	region: string | undefined;
	credentials: DeploymentClientCredentials;
	/** The stack's account, for the deploy role's ARN. */
	account: string | undefined;
	partition?: string;
	qualifier?: string;
	deployRoleOnly?: boolean;
}): Array<() => Promise<string>> {
	const get = async (credentials: DeploymentClientCredentials) => {
		const { CloudFormationClient, GetTemplateCommand } = await import('@aws-sdk/client-cloudformation');
		const client = new CloudFormationClient({ ...(o.region ? { region: o.region } : {}), ...credentials });
		try {
			return (await client.send(new GetTemplateCommand({ StackName: o.stack, TemplateStage: 'Original' }))).TemplateBody ?? '';
		} finally {
			client.destroy();
		}
	};
	const readers = o.deployRoleOnly ? [] : [() => get(o.credentials)];
	const { account, region } = o;
	if (account && region) {
		readers.push(async () => get(await deployRoleCredentials({ account, region, credentials: o.credentials, partition: o.partition, qualifier: o.qualifier })));
	}
	return readers;
}

const THROTTLED = /^(Throttling(Exception)?|ThrottledException|TooManyRequestsException|RequestLimitExceeded|SlowDown)$/;

/** Run `read`, and once more after `delayMs` when the first attempt was throttled. */
export async function retryOnThrottle<T>(read: () => Promise<T>, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), delayMs = 2_000): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (!THROTTLED.test((error as { name?: string }).name ?? '')) throw error;
		await sleep(delayMs);
		return read();
	}
}

/**
 * The sites the deployed stack declares, before `npm run deploy` changes it:
 * none when it isn't deployed yet. A read that fails for another reason (after
 * one retry on a throttle) stops the deploy when the stack may own an Amplify
 * app, since the deploy then can't tell whether the new template would delete
 * it; otherwise it is ignored, as before. Exported for tests.
 */
export async function readDeployedSites(o: {
	stack: string | undefined;
	readOutputs: () => Promise<Record<string, string>>;
	mayOwnApp: () => boolean;
	/** With no local signal: whether the deployed template declares an Amplify app (undefined: unreadable). */
	templateOwnsApp?: () => Promise<boolean | undefined>;
	sleep?: (ms: number) => Promise<void>;
}): Promise<AmplifySiteSpec[]> {
	if (!o.stack) return [];
	try {
		return sitesFromOutputs(await retryOnThrottle(o.readOutputs, o.sleep));
	} catch (error) {
		if (stackMissing(error)) return [];
		if (o.mayOwnApp() || (await o.templateOwnsApp?.()) === true) throw new Error(unreadableDeployedStack(o.stack, error));
		// No signal that the stack owns an Amplify app, and its template couldn't be read either: go
		// ahead, as a plain Hosting or API-only app always has (see the file header).
		return [];
	}
}

/** The deployed stack can't be read, so the deploy can't tell whether it would delete the stack's Amplify app. */
export function unreadableDeployedStack(stack: string, error: unknown): string {
	return (
		`Could not read the deployed stack ${stack} (${error instanceof Error ? error.message : String(error)}). npm run deploy reads it first, ` +
		"so that a change to AmplifyHosting can't delete the Amplify app with its environments. Nothing was deployed: check the credentials " +
		'(cloudformation:DescribeStacks), then run npm run deploy again.'
	);
}

/** CloudFormation's answer for a stack that doesn't exist: nothing is deployed yet. */
export const stackMissing = (error: unknown) =>
	(error as { name?: string }).name === 'ValidationError' && /does not exist/.test((error as Error).message ?? '');

/**
 * The CDK output directory relative to a site's directory, when it is inside
 * it: never uploaded. When it is the site's directory itself (`"output": "."`
 * in cdk.json), the cloud assembly's own files are left out instead.
 */
function outputInside(siteRoot: string, outputDir: string | undefined): string[] {
	if (!outputDir) return [];
	const rel = relative(siteRoot, outputDir);
	if (!rel) return [...ASSEMBLY_FILES];
	return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? [rel.split(sep).join('/')] : [];
}

/** What a cloud assembly holds at its top: the manifest, the templates and the staged assets. */
const ASSEMBLY_FILES = [
	'manifest.json',
	'tree.json',
	'cdk.out',
	'*.template.json',
	'*.assets.json',
	'*.metadata.json',
	'*.blocks-iam.json',
	'asset.*',
	'assembly-*/',
	'synth.lock',
	'read.*.lock',
];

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
		// The site's record names an account only when the stack pins one (see AmplifyHosting).
		checkAccount(spec, o.account, !!spec.account);
		log(`\n🌐 Deploying the site to Amplify (app ${spec.app}, environment ${spec.environment}, ${spec.region})...`);
		const api = o.apis(spec.region);
		try {
			const extraExcludes = outputInside(resolve(o.projectRoot, spec.root), o.outputDir);
			const result = await (o.deploy ?? deploySite)(spec, { stack: o.stack, projectRoot: o.projectRoot, api, log, extraExcludes });
			hostingUrl ??= result.domains[0] ?? result.url;
			log(`   Live: ${result.url}${result.domains.length ? ` and ${result.domains.join(', ')}` : ''} (deployment ${result.deploymentId})`);
			if (result.url !== spec.url || result.domains.join(',') !== [...(spec.domains ?? [])].sort().join(',')) {
				if (writeSiteContext(o.projectRoot, spec.contextKey, { url: result.url, domains: result.domains })) contextChanged = true;
				else if (!spec.contextKey) {
					// Synthesized without an account: no key can be trusted by one account only (see AmplifyHosting).
					log("⚠️  The stack was synthesized without an AWS account, so the site's URL can't be recorded and the API refuses the site's requests. Synthesize with credentials for the stack's account, or set env.account.");
				} else contextChanged = true;
			}
			// Preview's role (the production stack's) and an existing app's are read from Amplify. A
			// pipeline that runs cdk deploy and --site-only never runs the lookup before synth: record
			// the role here, so the next synth grants to it.
			if ((spec.environment === 'preview' || spec.existingApp) && result.roleArn) {
				if (writeSiteContext(o.projectRoot, spec.contextKey, { roleArn: result.roleArn })) {
					log(`   Recorded the environment's role in cdk.context.json: commit it, so the next cdk deploy applies the grants to site.role.`);
				}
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
			const { failed } = await removeSiteVariables(site, o.stack, api, o.log);
			const note = leftoverVariables(site, o.stack, failed);
			if (note) o.warn(note);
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
	const deployedStack = stack;
	let siteUrl: string | undefined;
	try {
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
	} finally {
		// The deployed stack's outputs already name only the new targets, so a failed site step must
		// still clean up the ones it dropped: no later deploy would know them.
		if (s.previousSites?.length && s.removeDropped) await s.removeDropped(s.previousSites, sites, deployedStack);
	}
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
