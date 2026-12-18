// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Where `npm run deploy` calls the Amplify site deploy (`amplify-site.ts`):
 * the lookup before `cdk deploy`, the site step after it, and the
 * `--site-only` form for a pipeline that runs `cdk deploy` itself.
 *
 * Nothing here guards against deleting the Amplify app: the stack keeps it by
 * default (see `AmplifyHosting`'s `removalPolicy`), so a rename, a removal or
 * a destroy never deletes the environments other stacks deploy in it.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import type { AmplifySiteSpec } from '../amplify/site-spec.js';
import { amplifySiteApi } from './amplify-site-aws.js';
import { deploySite, leftoverVariables, lookUpSites, removeSiteVariables, type SiteApi, sitesFromOutputs, sitesInAssembly, writeSiteContext } from './amplify-site.js';
import type { DeploymentClientCredentials } from './deployment-target.js';

/** The CDK Blocks backend's output key (the stack that holds the sites). */
const BACKEND_OUTPUT_KEY = 'ApiUrl';

export interface SiteStepResult {
	/** The URL of the (first) site deployed: its custom domain when it has one. */
	hostingUrl?: string;
	/** `cdk.context.json` now holds a URL or custom domains the stack wasn't synthesized with: deploy the stack again. */
	contextChanged: boolean;
	/**
	 * A site's URL is known, but the stack was synthesized without an account, so it can't be
	 * recorded and the API still trusts only the placeholder origin: it refuses the site's requests.
	 */
	untrusted?: boolean;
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
	o: {
		/** Amplify's environments-per-app quota in a Region (see {@link checkCustomEnvironmentPlan}). */
		environmentQuota?: (region: string) => Promise<number | undefined>;
		warn?: (line: string) => void;
	} = {},
): Promise<boolean> {
	const sites = sitesInAssembly(assemblyDir).map((s) => s.site);
	if (!sites.length) return false;
	for (const site of sites) checkAccount(site, account, site.accountPinned === true);
	const open: ReturnType<SiteApiFactory>[] = [];
	const apiFor = (region: string) => {
		const api = apis(region);
		open.push(api);
		return api;
	};
	try {
		for (const site of sites) await checkCustomEnvironmentPlan(site, apiFor, o.environmentQuota, o.warn ?? ((line) => console.warn(line)));
		return await lookUpSites(sites, projectRoot, apiFor);
	} finally {
		for (const a of open) a.destroy();
	}
}

/**
 * Amplify's quota on environments per app (L-591DCE19). It counts production
 * and preview: on the Basic plan it is 2, which leaves no room for a custom one.
 */
const ENVIRONMENT_QUOTA = 'L-591DCE19';
const PRESCRIBED_ENVIRONMENTS = 2;

/**
 * Before `cdk deploy` creates a custom environment: warn when the account's
 * Amplify plan looks like it allows none, so a CloudFormation refusal (402)
 * after the stack's other resources are created doesn't come unexplained.
 * Only a warning: the quota's value on each plan isn't documented, and
 * CloudFormation's refusal still stops the deploy. An environment that exists
 * already isn't checked, nor is anything when the quota can't be read.
 * Exported for tests.
 */
export async function checkCustomEnvironmentPlan(
	site: { app: string; environment: string; region: string; existingApp: boolean },
	apiFor: (region: string) => Pick<SiteApi, 'getEnvironment'>,
	quota: ((region: string) => Promise<number | undefined>) | undefined,
	warn: (line: string) => void,
): Promise<void> {
	if (site.existingApp || site.environment === 'production' || site.environment === 'preview' || !quota) return;
	let value: number | undefined;
	try {
		if (await apiFor(site.region).getEnvironment(site.app, site.environment)) return;
		value = await quota(site.region);
	} catch (error) {
		warn(
			`⚠️  Could not check whether the Amplify plan allows the custom environment ${site.environment} (${error instanceof Error ? error.message : String(error)}). ` +
				'Deploying anyway: on the Basic plan, CloudFormation refuses it.',
		);
		return;
	}
	if (value !== undefined && value <= PRESCRIBED_ENVIRONMENTS) {
		warn(
			`⚠️  The account's Amplify plan may not allow the custom environment ${site.environment}: quota ${ENVIRONMENT_QUOTA} is ${value}, ` +
				'which production and preview already use. On the Amplify Basic plan a custom environment (BLOCKS_AMPLIFY_ENV other than preview) ' +
				'needs the Amplify Pro plan, and CloudFormation refuses it. Deploying anyway.',
		);
	}
}

/** Service Quotas' value of {@link ENVIRONMENT_QUOTA} in a Region: the account's own, else AWS's default. Undefined when neither has one. */
export async function amplifyEnvironmentQuota(region: string, credentials: DeploymentClientCredentials): Promise<number | undefined> {
	const { ServiceQuotasClient, GetServiceQuotaCommand, GetAWSDefaultServiceQuotaCommand } = await import('@aws-sdk/client-service-quotas');
	const client = new ServiceQuotasClient({ region, ...credentials });
	const ids = { ServiceCode: 'amplifygen3', QuotaCode: ENVIRONMENT_QUOTA };
	try {
		try {
			const applied = (await client.send(new GetServiceQuotaCommand(ids))).Quota?.Value;
			if (applied !== undefined) return applied;
		} catch (error) {
			// Not applied to the account: AWS's default is what holds.
			if ((error as { name?: string }).name !== 'NoSuchResourceException') throw error;
		}
		return (await client.send(new GetAWSDefaultServiceQuotaCommand(ids))).Quota?.Value;
	} finally {
		client.destroy();
	}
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
 * The sites the deployed stack declares, before `npm run deploy` changes it:
 * none when it isn't deployed yet, undefined when no reader can read it. Only
 * to clean up the targets the stack no longer deploys to (see
 * {@link removeDroppedSites}), so a failed read stops nothing. Exported for tests.
 */
export async function readDeployedSites(o: {
	stack: string | undefined;
	/** The ways to read the stack's outputs, in order: the deploy's credentials, then the CDK deploy role. */
	readOutputs: Array<() => Promise<Record<string, string>>>;
}): Promise<AmplifySiteSpec[] | undefined> {
	if (!o.stack) return [];
	for (const read of o.readOutputs) {
		try {
			return sitesFromOutputs(await read());
		} catch (error) {
			if (stackMissing(error)) return [];
			// The next way to read it, or unknown.
		}
	}
	return undefined;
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
	let untrusted = false;
	for (const spec of sites) {
		// The site's record names an account only when the stack pins one (see AmplifyHosting).
		checkAccount(spec, o.account, !!spec.account);
		log(`\n🌐 Deploying the site to Amplify (app ${spec.app}, environment ${spec.environment}, ${spec.region})...`);
		const api = o.apis(spec.region);
		// Recorded under the key the stack was synthesized with, which names an account: only the verified one's.
		const record = (value: Parameters<typeof writeSiteContext>[2]) => {
			const refused = contextAccountRefusal(spec, o.account);
			if (refused) throw new Error(refused);
			return writeSiteContext(o.projectRoot, spec.contextKey, value);
		};
		try {
			// Before anything is uploaded: a site synthesized for another account isn't deployed at all. With
			// unverified credentials the account isn't known to differ: deployed, and refused only if it records.
			const refused = o.account ? contextAccountRefusal(spec, o.account) : undefined;
			if (refused) throw new Error(`${refused} The site wasn't deployed.`);
			const extraExcludes = outputInside(resolve(o.projectRoot, spec.root), o.outputDir);
			const result = await (o.deploy ?? deploySite)(spec, {
				stack: o.stack,
				projectRoot: o.projectRoot,
				api,
				log,
				extraExcludes,
				// Preview's role (the production stack's) and an existing app's are read from Amplify. A
				// pipeline that runs cdk deploy and --site-only never runs the lookup before synth: record
				// the role as soon as Amplify returns it, whatever the build does, so the next synth grants to it.
				onEnvironment: (environment) => {
					if (!(spec.environment === 'preview' || spec.existingApp) || !environment.roleArn || !spec.contextKey) return;
					// Another account's key: not recorded. The URL's record below then stops the step with why.
					if (contextAccountRefusal(spec, o.account)) return;
					if (record({ roleArn: environment.roleArn })) {
						log(`   Recorded the environment's role in cdk.context.json: commit it, so the next cdk deploy applies the grants to site.role.`);
					}
				},
			});
			hostingUrl ??= result.domains[0] ?? result.url;
			log(`   Live: ${result.url}${result.domains.length ? ` and ${result.domains.join(', ')}` : ''} (deployment ${result.deploymentId})`);
			if (result.url !== spec.url || result.domains.join(',') !== [...(spec.domains ?? [])].sort().join(',')) {
				if (!spec.contextKey) {
					// Synthesized without an account: no key can be trusted by one account only (see AmplifyHosting).
					untrusted = true;
					log("⚠️  The stack was synthesized without an AWS account, so the site's URL can't be recorded and the API refuses the site's requests. Synthesize with credentials for the stack's account, or set env.account.");
				} else {
					record({ url: result.url, domains: result.domains });
					contextChanged = true;
				}
			}
		} finally {
			api.destroy();
		}
	}
	return { hostingUrl, contextChanged, ...(untrusted ? { untrusted } : {}) };
}

/**
 * Why the site step must not record what it learned under the site's context
 * key, or undefined. The key names the account the stack was synthesized for;
 * for a stack without `env.account` that is the synth's credentials' account,
 * which a pipeline that promotes one assembly to another account doesn't
 * deploy with: the next synth would make the first account's API trust the
 * other account's site. Exported for tests.
 */
export function contextAccountRefusal(spec: Pick<AmplifySiteSpec, 'app' | 'environment' | 'contextKey'>, account: string | undefined): string | undefined {
	const keyAccount = /^cdk-blocks:amplify:([^:]+):/.exec(spec.contextKey)?.[1];
	if (!keyAccount || keyAccount === account) return undefined;
	return (
		`The site ${spec.app} (environment ${spec.environment}) was synthesized for account ${keyAccount}, but this deploy runs with credentials for ` +
		`${account ? `account ${account}` : 'an account that couldn\'t be verified (sts:GetCallerIdentity)'}, so nothing was recorded in cdk.context.json. ` +
		`The stack deployed from that synth trusts account ${keyAccount}'s site, not this one: its API refuses this site's requests, and sign-in redirects to the other site. ` +
		'Synthesize the stack with credentials for each account it deploys to, or set env.account on the stack (one stack per account), then deploy again.'
	);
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

/** What to say when a deploy failed on Amplify's environment quota, or undefined. */
export function amplifyPlanHint(text: string): string | undefined {
	if (!text.includes(ENVIRONMENT_QUOTA) && !/maximum number of environments for this app/i.test(text)) return undefined;
	return (
		"ℹ️  Amplify refused the custom environment: the app's plan allows no more environments (quota L-591DCE19). " +
		'On the Amplify Basic plan an app has only its production and preview environments; a custom environment ' +
		'(BLOCKS_AMPLIFY_ENV other than preview) needs the Amplify Pro plan.'
	);
}

/**
 * What to say when `cdk deploy` failed because an Amplify app or environment
 * the stack creates already exists, or undefined: by default an earlier
 * destroy kept it (see `AmplifyHosting`'s `removalPolicy`). `sites` are the
 * template's, for the Region and the environment. Exported for tests.
 */
export function amplifyAppExistsHint(
	text: string,
	sites: { app: string; environment: string; region: string; existingApp: boolean; contextKey?: string }[],
	/** Whether this project's cdk.context.json records the site's context key: the app was this project's. */
	recorded: (contextKey: string) => boolean = () => false,
): string | undefined {
	// CloudFormation's line for the failed resource: its type, then the handler's reason, which names the
	// app as `Resource "<name>" already exists` (or, from some handlers, `with identifier '<name>'`).
	const m = /AWS::AmplifyGen3::(App|Environment)\b[^\n]*?(?:Resource \\?"([^"\\]+)\\?"|with identifier '([^']+)') already exists/.exec(text);
	if (!m) return undefined;
	const type = m[1];
	const identifier = m[2] ?? m[3];
	const owned = sites.filter((s) => !s.existingApp && s.environment !== 'preview');
	// Exact names only: with apps shop and shop2 in one stack, the hint must not name shop for shop2.
	const [idApp, idEnv] = identifier.split('|');
	const site =
		type === 'App'
			? owned.find((s) => s.environment === 'production' && identifier === s.app)
			: owned.find((s) => s.environment !== 'production' && idApp === s.app && idEnv === s.environment);
	if (!site) return undefined;
	const where = `--app ${site.app} --region ${site.region}`;
	const what = type === 'App' ? `app ${site.app}` : `environment ${site.environment} of ${site.app}`;
	// Not known to be this project's: another project of the same name in the account, say. Its app is live.
	if (!site.contextKey || !recorded(site.contextKey)) {
		return (
			`ℹ️  An Amplify ${what} already exists in ${site.region}, and this project has no record of deploying it: ` +
			`it may be another project's. Choose another appName on AmplifyHosting${type === 'App' ? '' : ' or another environment name'}. ` +
			`If it is this project's (kept by an earlier npm run destroy from another checkout), see it with: aws amplifygen3 ${type === 'App' ? 'app get' : `env get --env ${site.environment}`} ${where}`
		);
	}
	if (type === 'App') {
		return (
			`ℹ️  The Amplify app ${site.app} already exists: an earlier npm run destroy (or a rename) kept it, as AmplifyHosting does by default. Either:
` +
			`   - delete it, with every environment in it: aws amplifygen3 app delete ${where}
` +
			'   - or use it as it is: set existingApp: true on AmplifyHosting.'
		);
	}
	return (
		`ℹ️  The Amplify environment ${site.environment} of ${site.app} already exists: an earlier npm run destroy kept it, as AmplifyHosting does by default. ` +
		`Delete it, then deploy again: aws amplifygen3 env delete --env ${site.environment} ${where}`
	);
}

/** The stack group that holds the Blocks backend (`ApiUrl`), else the first. */
export function mainStack(document: string): [string, Record<string, string>] {
	const groups = Object.entries(JSON.parse(document)) as [string, Record<string, string>][];
	return groups.find(([, group]) => group?.[BACKEND_OUTPUT_KEY]) ?? groups[0] ?? ['', {}];
}

/**
 * What to say about the apps and custom environments the stack created before
 * this deploy and no longer deploys (a new `appName`, `AmplifyHosting`
 * removed): the stack kept them, so they still serve. Empty when there are
 * none. Exported for tests.
 */
export function keptSitesNote(previous: AmplifySiteSpec[], current: AmplifySiteSpec[]): string[] {
	const id = (s: AmplifySiteSpec) => `${s.region}\0${s.app}\0${s.environment}`;
	const now = new Set(current.map(id));
	const lines: string[] = [];
	for (const site of previous.filter((s) => s.kept && !s.existingApp && s.environment !== 'preview' && !now.has(id(s)))) {
		const where = `--app ${site.app} --region ${site.region}`;
		const serving = `It still serves its last site${site.url ? ` at ${site.url}` : ''}.`;
		if (site.environment === 'production') {
			lines.push(
				`ℹ️  The stack no longer deploys the Amplify app ${site.app}, so it kept it, with its environments and IAM roles. ${serving}`,
				`   To delete the app with every environment in it: aws amplifygen3 app delete ${where}`,
			);
		} else {
			lines.push(
				`ℹ️  The stack no longer deploys the Amplify environment ${site.environment} of ${site.app}, so it kept it, with its IAM role. ${serving}`,
				`   To delete it: aws amplifygen3 env delete --env ${site.environment} ${where}`,
			);
		}
	}
	return lines;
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
	// The deployed stack's outputs now name only the new targets: clean up the ones it dropped before
	// the new site builds, since a stopped or failed build would leave them to no later deploy.
	if (s.previousSites?.length && s.removeDropped) await s.removeDropped(s.previousSites, sites, stack);
	for (const line of keptSitesNote(s.previousSites ?? [], sites)) s.log(line);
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
	if (site.untrusted) {
		throw new SiteOriginChangedError(
			`The site is deployed${site.hostingUrl ? ` at ${site.hostingUrl}` : ''}, but the stack ${s.stack} was synthesized without an AWS account, so its URL ` +
				"can't be recorded and the API refuses its requests. Synthesize with credentials for the stack's account (or set env.account on the stack) " +
				'and run cdk deploy, then this again: it records the URL, and says what to deploy next (npm run deploy does all of it by itself).',
		);
	}
	if (site.contextChanged) {
		throw new SiteOriginChangedError(
			`The site is deployed${site.hostingUrl ? ` at ${site.hostingUrl}` : ''}, but the stack ${s.stack} was deployed without its URL or custom domains, ` +
				'so the API refuses its requests. They are now in cdk.context.json: commit that file and run cdk deploy again (npm run deploy does both by itself).',
		);
	}
	return { outputs, hostingUrl: site.hostingUrl };
}
