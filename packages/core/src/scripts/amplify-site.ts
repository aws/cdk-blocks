// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Amplify site deploy: the step `npm run deploy` runs after `cdk deploy`
 * succeeds, for each `AmplifyHosting` in the stack (also `cdk-blocks deploy
 * --site-only`, for a pipeline that runs `cdk deploy` itself). CloudFormation
 * has no resource for a deployment, so the stack records the site's settings
 * (the `AmplifySite` output) and this step deploys it: it uploads the source,
 * starts a SOURCE_CODE deployment, prints the build's progress, waits for it
 * to go live and prints the URL. The backend is already deployed and live, so
 * the build can call the API.
 *
 * Ownership rules:
 *
 * - Every deployment this step makes carries a marker in its description,
 *   `cdk-blocks:<stack>:<key>`, where `<key>` hashes the site source and the
 *   variables it was deployed with. That is how a later deploy tells its own
 *   deployments from ones made with `aws amplifygen3 deploy`, a Git push, the
 *   console, or `aws amplifygen3 rollback`.
 * - Before deploying, the step checks what is live. The stack's own last live
 *   deployment is the newest successful one with its marker that the
 *   environment has routed to since it finished (so a stack that was destroyed
 *   and created again, or a retry after a failed build, still finds its own;
 *   one that finished but was never routed to, because the deploy was stopped
 *   first, doesn't count, and is routed to when it is this source). If
 *   something else is live, the site was changed outside the stack: with
 *   `onExternalDeployment: 'fail'` (the default) the step stops before changing
 *   anything; `'deploy'` replaces it with a warning.
 * - A deployment still running that this stack didn't make is an external
 *   change too (with `'deploy'`, it is waited for, so it can't go live after
 *   ours). One of this stack's own, for the same source, is followed; one for
 *   another source (an interrupted deploy) is cancelled. The deploy whose
 *   deployment was cancelled that way says another deploy superseded it.
 * - While the build runs, every poll checks the environment: what is live, and
 *   any deployment made outside the stack that wasn't there when the step first
 *   looked (one started during the upload too; it is also checked for once more
 *   just before ours is created). Under `'fail'`, a
 *   rollback, promotion or deployment made outside the stack meanwhile cancels
 *   ours and keeps theirs. Once ours succeeds, the step waits until it is live
 *   and checks again. One case it can't see: a promotion made between two polls
 *   that Amplify's own routing of our finished build replaces before the next.
 * - An existing app (`existingApp`) whose environment has never had a live
 *   deployment of this stack's: what is live is replaced, with a log line. A
 *   failed or interrupted first deploy doesn't count, so rerunning retries it.
 * - With `manageVariables` (preview and an existing app's environment, which the stack doesn't declare),
 *   the step sets the environment's variables itself, after the upload, before
 *   the build reads them. In the same call it records the keys it set, in a
 *   variable of the stack's own (`CDK_BLOCKS_OWNED_<hash>`), and later deletes
 *   only keys it set before and no longer declares, on that one environment.
 *   `npm run destroy` deletes the keys it set, except keys another stack's
 *   record also names. Variables set with `aws amplifygen3 var set` are never
 *   deleted.
 * - A failed build leaves the previous site live and the backend deployed;
 *   running `npm run deploy` again retries it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
	type AmplifySiteContext,
	type AmplifySiteMetadata,
	type AmplifySiteSpec,
	SITE_METADATA_TYPE,
	SITE_ORIGIN,
} from '../amplify/site-spec.js';
import { collectSource, digestOf, zip } from './amplify-source.js';

/** The marker prefix on deployments this step makes. */
export const MARKER_PREFIX = 'cdk-blocks';
/** The tags on deployments this step makes. */
const TAG_STACK = 'cdk-blocks:stack';
const TAG_KEY = 'cdk-blocks:deploy-key';
/** The prefix of the variable that records which keys a stack set on an environment. */
export const OWNED_VARIABLE_PREFIX = 'CDK_BLOCKS_OWNED_';

export interface Deployment {
	DeploymentId: string;
	Status: string;
	Description?: string;
	DeploymentArn?: string;
	CreatedAt?: Date;
	/** When it finished building (succeeded or failed). */
	EndedAt?: Date;
	DomainName?: string;
	StatusReason?: string;
	StatusReasonCode?: string;
	Steps?: Record<string, string>;
}
export interface Alias {
	AliasName: string;
	AliasArn?: string;
	Type: string;
	Url?: string;
	RoutingConfig?: { DeploymentId: string; Weight: number }[];
	/** When its routing last changed. */
	UpdatedAt?: Date;
}
export interface DomainAssociation {
	/** The fully qualified domain name. */
	domain: string;
	/** The alias it routes to, or undefined for a redirect. */
	aliasArn?: string;
	status: string;
}

/** The Amplify calls the step makes. Injected so tests can fake them. */
export interface SiteApi {
	/** The names of the app's environments (all pages), or undefined when the app doesn't exist. */
	listEnvironments?(app: string): Promise<string[] | undefined>;
	/** The environment, or undefined when the app or the environment doesn't exist. */
	getEnvironment(app: string, env: string): Promise<{ gitTriggers: string[]; roleArn?: string } | undefined>;
	/**
	 * Every deployment of the environment (all pages), or with `newerThan` only
	 * those created after it: Amplify lists newest first, so paging stops there.
	 */
	listDeployments(app: string, env: string, newerThan?: Date): Promise<Deployment[]>;
	getDeployment(app: string, env: string, id: string): Promise<Deployment>;
	/** Every alias of the environment (all pages). */
	listAliases(app: string, env: string): Promise<Alias[]>;
	/** Every domain association of the app (all pages). */
	listDomains(app: string): Promise<DomainAssociation[]>;
	routeAlias(app: string, env: string, alias: string, deploymentId: string): Promise<void>;
	createSourceUpload(digest: string): Promise<{ SourceUploadId: string; UploadUrl: string }>;
	putUpload(url: string, body: Buffer, digest: string): Promise<void>;
	createDeployment(app: string, env: string, uploadId: string, description: string, tags: Record<string, string>): Promise<Deployment>;
	/** Delete a deployment; on one still building, this cancels it. A missing one is not an error. */
	deleteDeployment(app: string, env: string, id: string): Promise<void>;
	/** The environment's variables (all pages). */
	listVariables(app: string, env: string): Promise<Record<string, string>>;
	putVariables(app: string, env: string, vars: Record<string, string>): Promise<void>;
	/** Delete the keys one by one. A missing app, environment or key is not an error. Returns the keys deleted. */
	deleteVariables(app: string, env: string, keys: string[]): Promise<string[]>;
	/** The last lines of a deployment's build log, or none when it can't be read. */
	buildLog?(app: string, deploymentId: string): Promise<string[]>;
}

export interface SiteDeployOptions {
	readonly stack: string;
	readonly projectRoot: string;
	readonly api: SiteApi;
	readonly log?: (line: string) => void;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly now?: () => number;
	/** How often to poll the build. @default 5000 */
	readonly pollMs?: number;
	/** How long the build may take. @default 45 minutes */
	readonly timeoutMs?: number;
	/** How long a succeeded deployment may take to go live. @default 3 minutes */
	readonly liveTimeoutMs?: number;
	/** More paths, relative to the site directory, never uploaded (the CDK output directory). */
	readonly extraExcludes?: readonly string[];
	/** Called with the environment as soon as Amplify returns it, before anything is deployed. */
	readonly onEnvironment?: (environment: { roleArn?: string }) => void;
}

export interface SiteDeployResult {
	readonly url: string;
	/** The custom domains routed to the environment, as origins, sorted. */
	readonly domains: string[];
	readonly deploymentId: string;
	readonly warnings: string[];
	/** The environment's IAM role, as Amplify reports it. */
	readonly roleArn?: string;
}

/** The deploy key: what makes two deployments of this stack the same site. */
export function deployKey(sourceDigest: string, variables: Record<string, string>): string {
	const vars = JSON.stringify(Object.keys(variables).sort().map((k) => [k, variables[k]]));
	return createHash('sha256').update(`${sourceDigest}\0${vars}`).digest('hex').slice(0, 16);
}

/**
 * The description this stack puts on a deployment (Amplify allows 256
 * characters). A stack name too long to fit is hashed, so the key is never cut.
 */
export function marker(stack: string, key: string): string {
	return `${stackPrefix(stack)}${key}`;
}
export function stackPrefix(stack: string): string {
	const full = `${MARKER_PREFIX}:${stack}:`;
	return full.length + 16 <= 256 ? full : `${MARKER_PREFIX}:${createHash('sha256').update(stack).digest('hex').slice(0, 32)}:`;
}
/** The variable recording the keys `stack` set on an environment. */
export function ownedVariable(stack: string): string {
	return `${OWNED_VARIABLE_PREFIX}${createHash('sha256').update(stack).digest('hex').slice(0, 12).toUpperCase()}`;
}
const ownedKeys = (value: string | undefined) => (value ?? '').split(' ').filter(Boolean);

const SUCCEEDED = 'SUCCEEDED';
const FAILED = new Set(['FAILED', 'CANCELLED', 'EXPIRED']);
const inFlight = (d: Deployment) => d.Status !== SUCCEEDED && !FAILED.has(d.Status);
const newestFirst = (a: Deployment, b: Deployment) => (b.CreatedAt?.getTime() ?? 0) - (a.CreatedAt?.getTime() ?? 0);
const time = (d: Date | undefined) => d?.getTime() ?? 0;

/** The environment's own alias: the one that serves its default URL. */
export const envAlias = (aliases: Alias[], env: string) =>
	aliases.find((a) => a.Type === 'ENVIRONMENT') ?? aliases.find((a) => a.AliasName === env);
const liveRoutes = (alias: Alias | undefined) => (alias?.RoutingConfig ?? []).filter((r) => r.Weight > 0).map((r) => r.DeploymentId);

/** What the step decided before deploying. */
export interface Plan {
	/** Why what is live (or running) isn't the stack's, or undefined. */
	external?: string;
	/** The live deployment is already this source: nothing to deploy. */
	alreadyLive?: Deployment;
	/** This stack's deployment of this source, still running: follow it. */
	follow?: Deployment;
	/** This stack's deployment of this source, finished but never routed to (the deploy was stopped first): route to it. */
	route?: Deployment;
	/** This stack's running deployments of another source: cancel them. */
	cancel: Deployment[];
	/** Running deployments made outside the stack. */
	runningExternal: Deployment[];
	/** An existing app's site is being taken over. */
	takeover?: string;
}

/** The decision, from the environment's deployments and what is live. Pure, for tests. */
export function plan(o: {
	stack: string;
	key: string;
	deployments: Deployment[];
	live: Deployment[];
	existingApp: boolean;
	/** When the environment's alias last changed its routing. */
	aliasUpdatedAt?: Date;
}): Plan {
	const prefix = stackPrefix(o.stack);
	const target = marker(o.stack, o.key);
	const ours = (d: { Description?: string }) => (d.Description ?? '').startsWith(prefix);
	const anyStack = (d: { Description?: string }) => (d.Description ?? '').startsWith(`${MARKER_PREFIX}:`);
	const liveIds = new Set(o.live.map((d) => d.DeploymentId));
	// A finished deployment the alias hasn't been routed to since: its routing last changed before it ended.
	const neverRouted = (d: Deployment) => !liveIds.has(d.DeploymentId) && !!o.aliasUpdatedAt && !!d.EndedAt && time(o.aliasUpdatedAt) < time(d.EndedAt);
	const succeeded = o.deployments.filter((d) => ours(d) && d.Status === SUCCEEDED).sort(newestFirst);
	// The stack's newest deployment that has been live.
	const last = succeeded.find((d) => !neverRouted(d));
	const unrouted = succeeded.find((d) => neverRouted(d) && d.Description === target && time(d.CreatedAt) > time(last?.CreatedAt));
	const running = o.deployments.filter(inFlight);
	const follow = running.find((d) => d.Description === target);
	const cancel = running.filter((d) => ours(d) && d.Description !== target);
	const runningExternal = running.filter((d) => !ours(d));
	const result: Plan = { cancel, runningExternal, follow };

	const live = o.live;
	if (live.length === 1 && last && live[0].DeploymentId === last.DeploymentId) {
		if (unrouted && !follow) result.route = unrouted;
		else if (live[0].Description === target && runningExternal.length === 0 && !follow) result.alreadyLive = live[0];
	} else if (live.length > 1) {
		if (!(live.every(ours) && last && live.some((d) => d.DeploymentId === last.DeploymentId))) {
			result.external = `Traffic is split between deployments ${live.map((d) => d.DeploymentId).join(', ')} (a gradual rollout), not all of them this stack's.`;
		}
	} else if (live.length === 1) {
		const [d] = live;
		if (ours(d)) {
			result.external = `Deployment ${d.DeploymentId} is live, but it is not the one this stack deployed last${last ? ` (${last.DeploymentId})` : ''}. It was made by this stack earlier, so the site was most likely rolled back in Amplify.`;
		} else if (o.existingApp && !last && !anyStack(d)) {
			result.takeover = `No deployment of this stack has been live in this environment yet, and existingApp is set: deployment ${d.DeploymentId}, which is live, will be replaced.`;
			if (unrouted && !follow) result.route = unrouted;
		} else {
			result.external = `Deployment ${d.DeploymentId} is live, and it was not made by this stack (description: ${JSON.stringify(d.Description || 'none')}). It was deployed with the Amplify CLI, a Git push or the console, or rolled back to.`;
		}
	} else if (unrouted && !follow) {
		result.route = unrouted;
	}
	if (!result.external && runningExternal.length) {
		result.external = `Deployment ${runningExternal.map((d) => d.DeploymentId).join(', ')} is in progress and was not made by this stack.`;
	}
	return result;
}

/** Why the step stopped: the site was changed outside the stack. */
export class ExternalDeploymentError extends Error {
	override readonly name = 'ExternalDeploymentError';
}
/** The site's build failed. */
export class SiteBuildError extends Error {
	override readonly name = 'SiteBuildError';
}
/** Another deploy of the same stack, for another source, cancelled this one's deployment. */
export class SiteSupersededError extends Error {
	override readonly name = 'SiteSupersededError';
}

const refusal = (why: string) =>
	new ExternalDeploymentError(
		`${why} Deploying would replace it, so the site was not changed. ` +
			`If the stack's version should win, set onExternalDeployment: 'deploy' on AmplifyHosting and run npm run deploy again. ` +
			'Otherwise bring the site source in this project up to date with what is live first.',
	);

/** Deploy one site. Throws {@link ExternalDeploymentError}, {@link SiteBuildError} or {@link SiteSupersededError} with a message fit for the terminal. */
export async function deploySite(spec: AmplifySiteSpec, o: SiteDeployOptions): Promise<SiteDeployResult> {
	const log = o.log ?? ((line: string) => console.log(line));
	const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const now = o.now ?? Date.now;
	const pollMs = o.pollMs ?? 5_000;
	const { api, stack } = o;
	const app = spec.app;
	const env = spec.environment;
	const warnings: string[] = [];
	const warn = (w: string) => {
		warnings.push(w);
		log(`⚠️  ${w}`);
	};

	const environment = await api.getEnvironment(app, env);
	if (!environment) throw new Error(missingEnvironment(spec));
	o.onEnvironment?.(environment);
	if (!spec.allowGitDeploys && environment.gitTriggers.length) {
		const off = `aws amplifygen3 env edit --app ${app} --env ${env} --deploy-on-push disable --deploy-on-pull-request disable --deploy-on-fork-pull-request disable`;
		warn(
			spec.existingApp
				? `Git deploy triggers (${environment.gitTriggers.join(', ')}) are on for ${env}: each push deploys without the stack and stops the next npm run deploy. The stack doesn't manage this existing app's Git settings; turn them off with: ${off}`
				: `Git deploy triggers (${environment.gitTriggers.join(', ')}) were turned on for ${env} outside the stack: each push deploys without it and stops the next npm run deploy. Turn them off with: ${off}, or set allowGitDeploys: true.`,
		);
	}

	const root = resolve(o.projectRoot, spec.root);
	const files = collectSource(root, spec.exclude, warn, o.extraExcludes);
	if (!files.some((f) => f.name === 'package.json')) throw new Error(`The site directory ${root} has no package.json.`);
	if (!files.some((f) => f.name === 'package-lock.json')) {
		warn(`The site directory ${root} has no package-lock.json; Amplify's npm ci needs one.`);
	}
	const body = zip(files);
	const digest = digestOf(body);
	const key = deployKey(digest, spec.variables);
	const target = marker(stack, key);

	const [deployments, aliases] = await Promise.all([api.listDeployments(app, env), api.listAliases(app, env)]);
	const alias = envAlias(aliases, env);
	const liveAtStart = liveRoutes(alias);
	// Read the live deployments directly: the list may not reach back to them.
	const live = await Promise.all(liveAtStart.map((id) => api.getDeployment(app, env, id)));
	const p = plan({ stack, key, deployments, live, existingApp: spec.existingApp, aliasUpdatedAt: alias?.UpdatedAt });
	// What the environment held when the step looked. A deployment made outside the stack that isn't in
	// this list started after it, whatever its creation time says (it can predate ours by the upload).
	const seen = new Set(deployments.map((d) => d.DeploymentId));
	const newestSeen = Math.max(0, ...deployments.map((d) => time(d.CreatedAt)));
	const since = newestSeen ? new Date(newestSeen - 1) : undefined;
	const outsideSince = async () =>
		(await api.listDeployments(app, env, since)).filter(
			(d) => !seen.has(d.DeploymentId) && !(d.Description ?? '').startsWith(stackPrefix(stack)) && (d.Status === SUCCEEDED || inFlight(d)),
		);

	if (p.external) {
		if (spec.onExternalDeployment === 'fail') throw refusal(p.external);
		warn(`${p.external} It will be replaced, because onExternalDeployment is 'deploy'.`);
	}
	if (p.takeover) log(`   ${p.takeover}`);
	for (const d of p.cancel) {
		await api.deleteDeployment(app, env, d.DeploymentId);
		log(`   Cancelled this stack's unfinished deployment ${d.DeploymentId} of an earlier source.`);
	}
	if (p.alreadyLive && alias?.Url) {
		log(`   The site for this source is already live (deployment ${p.alreadyLive.DeploymentId}).`);
		if (spec.manageVariables) await syncVariables(spec, o, warn, log);
		return {
			url: alias.Url.replace(/\/+$/, ''),
			domains: await customDomains(api, app, alias, log),
			deploymentId: p.alreadyLive.DeploymentId,
			warnings,
			...(environment.roleArn ? { roleArn: environment.roleArn } : {}),
		};
	}
	// With 'deploy', wait for someone else's running deployments, so they can't go live after ours.
	for (const d of p.runningExternal) {
		log(`   Waiting for deployment ${d.DeploymentId}, started outside the stack, to finish...`);
		await waitFinished(api, app, env, d.DeploymentId, sleep, now, o.timeoutMs ?? 45 * 60_000, pollMs);
	}

	let ours: Deployment;
	if (p.route) {
		ours = p.route;
		log(`   Deployment ${ours.DeploymentId} of this source finished, but the deploy stopped before it went live; making it live.`);
	} else if (p.follow) {
		ours = p.follow;
		log(`   Deployment ${ours.DeploymentId} for this source is already running; following it.`);
	} else {
		log(`   Uploading the site source (${files.length} files, ${Math.ceil(body.length / 1024)} KB)...`);
		const upload = await api.createSourceUpload(digest);
		await api.putUpload(upload.UploadUrl, body, digest);
		// A deploy started outside the stack while the source uploaded: under 'fail' stop before anything
		// changes, under 'deploy' let it finish first, so it can't go live after ours.
		const meanwhile = await outsideSince();
		if (meanwhile.length) {
			const ids = meanwhile.map((d) => d.DeploymentId).join(', ');
			if (spec.onExternalDeployment === 'fail') throw refusal(`Deployment ${ids} was started outside the stack while the site source was uploading.`);
			for (const d of meanwhile) {
				log(`   Waiting for deployment ${d.DeploymentId}, started outside the stack during the upload, to finish...`);
				await waitFinished(api, app, env, d.DeploymentId, sleep, now, o.timeoutMs ?? 45 * 60_000, pollMs);
				seen.add(d.DeploymentId);
			}
		}
		// After the upload, before the build, which reads them.
		if (spec.manageVariables) await syncVariables(spec, o, warn, log);
		// When ours started, by this machine's clock until Amplify's own time is read: CreateDeployment
		// doesn't return it, and it bounds which deployments came after ours.
		const startedAt = new Date(now());
		ours = await api.createDeployment(app, env, upload.SourceUploadId, target, { [TAG_STACK]: stack.slice(0, 256), [TAG_KEY]: key });
		ours = { ...ours, CreatedAt: ours.CreatedAt ?? startedAt };
		log(`   Started Amplify deployment ${ours.DeploymentId}.`);
	}
	const result = await follow(spec, o, ours, new Set(liveAtStart), seen, since, !!p.route, warnings, warn, log, sleep, now, pollMs);
	return { ...result, ...(environment.roleArn ? { roleArn: environment.roleArn } : {}) };
}

function missingEnvironment(s: { existingApp: boolean; app: string; environment: string; region: string }): string {
	return s.existingApp
		? `Amplify app "${s.app}" has no environment "${s.environment}" in ${s.region}. existingApp is set, so the stack doesn't create the app: ` +
				'create it first (aws amplifygen3 create), check the Region, or remove existingApp to let the stack create the app.'
		: `Amplify app "${s.app}" has no environment "${s.environment}" in ${s.region}. The production stack owns the app and its preview environment: deploy it first (unset BLOCKS_AMPLIFY_ENV).`;
}

/** A domain association that serves: its certificate and DNS are set up. */
const ACTIVE_DOMAIN = 'ACTIVE';

/**
 * The custom domains routed to the environment's alias that are active, as
 * sorted origins. One still being set up (DNS or certificate validation) isn't
 * trusted yet, since sign-in would redirect to a name that doesn't resolve; the
 * next deploy after it is active picks it up.
 */
async function customDomains(api: SiteApi, app: string, alias: Alias | undefined, note: (line: string) => void = () => {}): Promise<string[]> {
	if (!alias?.AliasArn) return [];
	const routed = (await api.listDomains(app)).filter((d) => d.aliasArn === alias.AliasArn);
	for (const d of routed.filter((x) => x.status !== ACTIVE_DOMAIN)) {
		note(`   The custom domain ${d.domain} is ${d.status.toLowerCase().replace(/_/g, ' ')}, not active yet: the API trusts it from the first npm run deploy after it is active.`);
	}
	const origins = routed.filter((d) => d.status === ACTIVE_DOMAIN).map((d) => `https://${d.domain.toLowerCase()}`);
	return [...new Set(origins.filter((o) => SITE_ORIGIN.test(o)))].sort();
}

/** Wait for a deployment to finish, whatever its outcome. */
async function waitFinished(
	api: SiteApi,
	app: string,
	env: string,
	id: string,
	sleep: (ms: number) => Promise<void>,
	now: () => number,
	timeoutMs: number,
	pollMs: number,
): Promise<void> {
	const deadline = now() + timeoutMs;
	for (;;) {
		let d: Deployment;
		try {
			d = await api.getDeployment(app, env, id);
		} catch (e) {
			if ((e as { name?: string }).name === 'ResourceNotFoundException') return;
			throw e;
		}
		if (!inFlight(d)) return;
		if (now() > deadline) throw new Error(`Deployment ${id}, started outside the stack, is still running. Run npm run deploy again once it has finished.`);
		await sleep(pollMs);
	}
}

/**
 * Put the declared variables, with the record of their keys in the same call,
 * and delete the ones this stack set before and no longer declares.
 */
async function syncVariables(spec: AmplifySiteSpec, o: SiteDeployOptions, warn: (w: string) => void, log: (line: string) => void): Promise<void> {
	const { api, stack } = o;
	const declared = spec.variables;
	const record = ownedVariable(stack);
	const current = await api.listVariables(spec.app, spec.environment);
	const before = ownedKeys(current[record]);
	for (const [k, v] of Object.entries(declared)) {
		if (k in current && current[k] !== v && !before.includes(k)) {
			warn(`The variable ${k} on ${spec.environment} was set outside the stack; the stack's value replaces it.`);
		}
	}
	const keys = Object.keys(declared).sort();
	const stale = before.filter((k) => !(k in declared) && k in current);
	// The record keeps naming a stale key until it is deleted: a delete that fails (a throttle, a
	// stopped deploy) leaves it recorded, so the next deploy, or the destroy, deletes it.
	const recordOf = (ks: string[]) => [...new Set(ks)].sort().join(' ');
	await api.putVariables(spec.app, spec.environment, { ...declared, [record]: recordOf([...keys, ...stale]) });
	if (stale.length) {
		const removed = await api.deleteVariables(spec.app, spec.environment, stale);
		await api.putVariables(spec.app, spec.environment, { [record]: recordOf([...keys, ...stale.filter((k) => !removed.includes(k))]) });
	}
	log(`   Set ${keys.length} variable(s) on ${spec.environment}${stale.length ? `, removed ${stale.join(', ')}` : ''}.`);
}

/** Follow our deployment until it is live. */
async function follow(
	spec: AmplifySiteSpec,
	o: SiteDeployOptions,
	ours: Deployment,
	liveAtStart: Set<string>,
	/** The deployments the environment held before ours, and a bound just before the newest of them. */
	seen: Set<string>,
	since: Date | undefined,
	routeNow: boolean,
	warnings: string[],
	warn: (w: string) => void,
	log: (line: string) => void,
	sleep: (ms: number) => Promise<void>,
	now: () => number,
	pollMs: number,
): Promise<SiteDeployResult> {
	const { api, stack } = o;
	const app = spec.app;
	const env = spec.environment;
	const id = ours.DeploymentId;
	const policy = spec.onExternalDeployment;
	const prefix = stackPrefix(stack);
	const deadline = now() + (o.timeoutMs ?? 45 * 60_000);
	let shown = '';
	const show = (d: Deployment) => {
		const steps = Object.entries(d.Steps ?? {})
			.map(([k, v]) => `${k} ${v.toLowerCase()}`)
			.join(', ');
		const line = `${d.Status}${steps ? ` (${steps})` : ''}`;
		if (line !== shown) log(`   Amplify build: ${line.toLowerCase()}`);
		shown = line;
	};
	/** What is live that this deploy didn't put there and wasn't live at the start. */
	const changedOutside = (liveNow: string[]) => liveNow.filter((x) => x !== id && !liveAtStart.has(x));
	let createdAt = ours.CreatedAt;
	/**
	 * Deployments made outside the stack that the environment didn't hold when
	 * the step first looked, building or succeeded: one could go live after ours.
	 * A failed one changes nothing. Compared with that first list, not with our
	 * creation time: one started while the source uploaded is older than ours.
	 * Read newest first, only back to that list, so a long history isn't paged on every poll.
	 */
	const startedOutside = async (): Promise<Deployment[]> =>
		(await api.listDeployments(app, env, since))
			.sort(newestFirst)
			.filter(
				(d) =>
					d.DeploymentId !== id &&
					!(d.Description ?? '').startsWith(prefix) &&
					!seen.has(d.DeploymentId) &&
					(d.Status === SUCCEEDED || inFlight(d)),
			);

	/** Keep what was made live outside the stack, and make sure ours never goes live. */
	const keepTheirs = async (theirs: string[], what: string): Promise<never> => {
		let note = '';
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				const a = envAlias(await api.listAliases(app, env), env);
				const fresh = liveRoutes(a);
				if (fresh.includes(id) && a && theirs.length === 1) await api.routeAlias(app, env, a.AliasName, theirs[0]);
				await api.deleteDeployment(app, env, id);
				note = '';
				break;
			} catch (e) {
				// Amplify refuses a routing change, or deleting a deployment the alias routes to, while another is in flight.
				note = ` (Removing ${id} failed: ${(e as Error).message}; remove it with the Amplify console if it is still there.)`;
				if ((e as { name?: string }).name !== 'ConflictException') break;
				await sleep(pollMs);
			}
		}
		throw new ExternalDeploymentError(
			`Deployment ${theirs.join(', ')} went live outside the stack while this stack's deployment ${id} was building. ` +
				`It was kept live, and ${id} was ${what}.${note} If the stack's version should win, set onExternalDeployment: 'deploy' and run npm run deploy again.`,
		);
	};
	/** A deployment started outside the stack meanwhile, not live yet: cancel ours, so theirs is what goes live. */
	const yieldTo = async (theirs: Deployment[]): Promise<never> => {
		const ids = theirs.map((d) => d.DeploymentId).join(', ');
		const live = liveRoutes(envAlias(await api.listAliases(app, env), env));
		if (live.includes(id)) {
			const done = theirs.filter((d) => d.Status === SUCCEEDED);
			if (done.length === 1) return keepTheirs([done[0].DeploymentId], 'removed');
			throw new ExternalDeploymentError(
				`Deployment ${ids} was started outside the stack while this stack's deployment ${id} was building, and is still building. ` +
					`${id} is live until it finishes. If the stack's version should win, set onExternalDeployment: 'deploy' and run npm run deploy again.`,
			);
		}
		await api.deleteDeployment(app, env, id).catch(() => {});
		throw new ExternalDeploymentError(
			`Deployment ${ids} was started outside the stack while this stack's deployment ${id} was building, so ${id} was cancelled and theirs goes live. ` +
				"If the stack's version should win, set onExternalDeployment: 'deploy' and run npm run deploy again.",
		);
	};
	/** Ours was cancelled or deleted: by another deploy of this stack (a newer source), or outside it. */
	const stopped = async (status: string): Promise<never> => {
		// Another deploy of this stack cancels ours before it uploads and starts its own: give it
		// five minutes to appear, long enough for a large upload.
		let newer: Deployment | undefined;
		for (let attempt = 0; attempt < 60 && !newer; attempt++) {
			if (attempt) await sleep(Math.max(pollMs, 5_000));
			newer = (await api.listDeployments(app, env, createdAt))
				.filter((d) => d.DeploymentId !== id && (d.Description ?? '').startsWith(prefix) && time(d.CreatedAt) > time(createdAt))
				.sort(newestFirst)[0];
		}
		if (newer) {
			throw new SiteSupersededError(
				`Deployment ${id} was cancelled by another npm run deploy of this stack, which started deployment ${newer.DeploymentId} for a different source. ` +
					'That deploy carries on, and this one stopped; the backend is deployed. If this source should win, run npm run deploy again once the other has finished.',
			);
		}
		throw new SiteBuildError(
			`Amplify deployment ${id} was ${status} outside this deploy (in the console or with the Amplify CLI). The backend is deployed, and the site still serves its previous deployment. Run npm run deploy again to deploy the site.`,
		);
	};

	for (;;) {
		let d: Deployment;
		try {
			d = await api.getDeployment(app, env, id);
		} catch (e) {
			if ((e as { name?: string }).name === 'ResourceNotFoundException') return stopped('deleted');
			throw e;
		}
		createdAt = d.CreatedAt ?? createdAt;
		show(d);
		if (d.Status === 'CANCELLED') return stopped('cancelled');
		if (FAILED.has(d.Status)) {
			const tail = (await api.buildLog?.(app, id).catch(() => [])) ?? [];
			const detail = tail.length ? cleanReason(tail.join('\n')) : cleanReason(d.StatusReason);
			throw new SiteBuildError(
				`The Amplify build of deployment ${id} ${d.Status.toLowerCase()}${d.StatusReasonCode ? ` (${d.StatusReasonCode})` : ''}:\n${indent(detail)}\n` +
					`The backend is deployed, and the site still serves its previous deployment. Fix the site and run npm run deploy again.\n` +
					`Full log: aws amplifygen3 logs --app ${app} --env ${env} --log-type deployment --deployment-id ${id} --region ${spec.region}`,
			);
		}
		if (policy === 'fail') {
			const outside = changedOutside(liveRoutes(envAlias(await api.listAliases(app, env), env)));
			if (outside.length) return keepTheirs(outside, d.Status === SUCCEEDED ? 'removed' : 'cancelled');
			const started = await startedOutside();
			if (started.length) return yieldTo(started);
		}
		if (d.Status === SUCCEEDED) break;
		if (now() > deadline) {
			throw new SiteBuildError(`Amplify deployment ${id} is still building. It keeps going: run npm run deploy again to follow it.`);
		}
		await sleep(pollMs);
	}

	// Amplify routes the environment to a finished deployment itself. Wait for it, and check once more.
	const liveTimeoutMs = o.liveTimeoutMs ?? 3 * 60_000;
	let liveDeadline = now() + liveTimeoutMs;
	let routed = false;
	for (;;) {
		const alias = envAlias(await api.listAliases(app, env), env);
		const liveNow = liveRoutes(alias);
		if (policy === 'fail') {
			const outside = changedOutside(liveNow);
			if (outside.length) return keepTheirs(outside, 'removed');
			const started = await startedOutside();
			if (started.length) return yieldTo(started);
		} else {
			// 'deploy': the stack's version wins. A deployment started outside the stack meanwhile (a Git
			// push) could go live after ours: wait for it to finish, then make ours live again if it took over.
			const started = await startedOutside();
			if (started.length) {
				for (const d of started) {
					seen.add(d.DeploymentId);
					if (!inFlight(d)) continue;
					log(`   Waiting for deployment ${d.DeploymentId}, started outside the stack, to finish...`);
					await waitFinished(api, app, env, d.DeploymentId, sleep, now, o.timeoutMs ?? 45 * 60_000, pollMs);
				}
				warn(
					`Deployment ${started.map((d) => d.DeploymentId).join(', ')} was started outside the stack while ${id} was deploying; ` +
						`${id} replaces it, because onExternalDeployment is 'deploy'.`,
				);
				routed = false;
				liveDeadline = now() + liveTimeoutMs;
				continue;
			}
			const outside = changedOutside(liveNow);
			if (outside.length && alias) {
				// Theirs went live after ours finished: route the environment back to ours.
				try {
					await api.routeAlias(app, env, alias.AliasName, id);
					routed = true;
				} catch (e) {
					if ((e as { name?: string }).name !== 'ConflictException') throw e;
				}
				if (now() > liveDeadline) {
					throw new ExternalDeploymentError(
						`Deployment ${outside.join(', ')}, made outside the stack, is live instead of this stack's deployment ${id}, and routing back to ${id} kept failing. ` +
							`The site serves ${outside.join(', ')}. Run npm run deploy again to replace it.`,
					);
				}
				await sleep(pollMs);
				continue;
			}
		}
		if (liveNow.includes(id) && alias?.Url) {
			const url = alias.Url.replace(/\/+$/, '');
			if (!SITE_ORIGIN.test(url)) {
				throw new Error(`Amplify returned no https URL for environment ${env} of ${app} (got ${JSON.stringify(alias.Url)}).`);
			}
			if (liveNow.length > 1) warn(`Deployment ${id} is rolling out gradually; it serves part of the traffic so far.`);
			return { url, domains: await customDomains(api, app, alias, log), deploymentId: id, warnings };
		}
		if (alias && !routed && (routeNow || now() > liveDeadline - liveTimeoutMs / 2)) {
			// The environment doesn't route to the newest deployment by itself (manual routing, or a
			// deployment whose deploy was stopped before it went live): route it.
			try {
				await api.routeAlias(app, env, alias.AliasName, id);
				routed = true;
			} catch (e) {
				if ((e as { name?: string }).name !== 'ConflictException') throw e;
			}
		}
		if (now() > liveDeadline) {
			throw new Error(`Amplify deployment ${id} succeeded but isn't live after ${Math.round(liveTimeoutMs / 1000)} s. Check the environment in the Amplify console.`);
		}
		await sleep(pollMs);
	}
}

function indent(text: string): string {
	return text
		.split('\n')
		.map((l) => `   ${l}`)
		.join('\n');
}

/** A build failure reason fit for a terminal: Amplify's carries the build log, with its ANSI colors. */
export function cleanReason(reason: string | undefined): string {
	if (!reason) return 'no reason given';
	const text = reason
		// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
		// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ')
		.trim();
	const lines = text.split('\n');
	return lines.length > 40 ? lines.slice(-40).join('\n') : text;
}

/**
 * Delete the variables the stack set on the environment, from its record,
 * then the record: `npm run destroy` of a stack whose site variables the step
 * set, or a site the stack no longer declares. A key another stack's record
 * also names (it took the environment over) is kept. Each key is deleted on its
 * own, and one that fails doesn't stop the others; the record is deleted only
 * when every key went, so nothing it names is forgotten. Returns the keys
 * deleted and the keys that couldn't be (see {@link leftoverVariables}).
 */
export async function removeSiteVariables(
	spec: Pick<AmplifySiteSpec, 'app' | 'environment' | 'manageVariables'>,
	stack: string,
	api: SiteApi,
	log: (line: string) => void,
): Promise<{ deleted: string[]; failed: { key: string; error: string }[] }> {
	const none = { deleted: [], failed: [] };
	if (!spec.manageVariables) return none;
	if (!(await api.getEnvironment(spec.app, spec.environment))) return none;
	const current = await api.listVariables(spec.app, spec.environment);
	const record = ownedVariable(stack);
	if (!(record in current)) return none;
	const others = new Set(
		Object.entries(current)
			.filter(([k]) => k.startsWith(OWNED_VARIABLE_PREFIX) && k !== record)
			.flatMap(([, v]) => ownedKeys(v)),
	);
	const keys = ownedKeys(current[record]).filter((k) => k in current && !others.has(k));
	const deleted: string[] = [];
	const failed: { key: string; error: string }[] = [];
	for (const key of keys) {
		try {
			deleted.push(...(await api.deleteVariables(spec.app, spec.environment, [key])));
		} catch (e) {
			failed.push({ key, error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (!failed.length) {
		try {
			await api.deleteVariables(spec.app, spec.environment, [record]);
		} catch (e) {
			failed.push({ key: record, error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (deleted.length || !failed.length) {
		log(`   Removed the variables the stack set on ${spec.environment}${deleted.length ? `: ${deleted.join(', ')}` : ' (none were left)'}.`);
	}
	return { deleted, failed };
}

/** What to tell the user about variables that couldn't be deleted, with the command for each, or undefined. */
export function leftoverVariables(
	site: Pick<AmplifySiteSpec, 'app' | 'environment' | 'region'>,
	stack: string,
	failed: { key: string; error: string }[],
): string | undefined {
	if (!failed.length) return undefined;
	const keys = [...new Set([...failed.map((f) => f.key), ownedVariable(stack)])];
	return [
		`⚠️  Could not remove ${failed.length === 1 ? 'a variable' : 'variables'} the stack set on Amplify environment ${site.environment} of ${site.app} (${failed[0].error}). Remove ${keys.length === 1 ? 'it' : 'them'} with:`,
		...keys.map((k) => `     aws amplifygen3 var unset ${k} --app ${site.app} --env ${site.environment} --region ${site.region}`),
	].join('\n');
}

/** The sites in a stack's outputs (`AmplifySite<hash>` outputs). */
export function sitesFromOutputs(outputs: Record<string, string>): AmplifySiteSpec[] {
	return Object.entries(outputs)
		// `AmplifySite` (SITE_OUTPUT_ID) and CDK's 8-character hash.
		.filter(([k]) => /AmplifySite[0-9A-F]{8}$/.test(k))
		.map(([, v]) => JSON.parse(v) as AmplifySiteSpec)
		.filter((s) => s?.v === 1);
}

/** The sites' metadata in a cloud assembly, per stack name. */
export function sitesInAssembly(assemblyDir: string): { stack: string; site: AmplifySiteMetadata }[] {
	type Entries = Record<string, { type: string; data: unknown }[]>;
	const manifest = JSON.parse(readFileSync(join(assemblyDir, 'manifest.json'), 'utf-8')) as {
		artifacts?: Record<string, { type?: string; properties?: { stackName?: string }; metadata?: Entries; additionalMetadataFile?: string }>;
	};
	const out: { stack: string; site: AmplifySiteMetadata }[] = [];
	for (const [id, artifact] of Object.entries(manifest.artifacts ?? {})) {
		if (artifact.type !== 'aws:cloudformation:stack') continue;
		// The CDK CLI writes a stack's construct metadata to a file of its own (`<stack>.metadata.json`).
		const more: Entries = artifact.additionalMetadataFile
			? (JSON.parse(readFileSync(join(assemblyDir, artifact.additionalMetadataFile), 'utf-8')) as Entries)
			: {};
		for (const entries of [...Object.values(artifact.metadata ?? {}), ...Object.values(more)]) {
			for (const e of entries) {
				if (e.type === SITE_METADATA_TYPE) out.push({ stack: artifact.properties?.stackName ?? id, site: e.data as AmplifySiteMetadata });
			}
		}
	}
	return out;
}

/** What Amplify knows about an environment that the stack needs: its URL, custom domains and role. */
export async function environmentContext(api: SiteApi, app: string, env: string): Promise<AmplifySiteContext | undefined> {
	const environment = await api.getEnvironment(app, env);
	if (!environment) return undefined;
	const alias = envAlias(await api.listAliases(app, env), env);
	const url = alias?.Url?.replace(/\/+$/, '');
	return {
		// Present even when there is none, so a cached URL is cleared (see writeSiteContext).
		url: url && SITE_ORIGIN.test(url) ? url : undefined,
		domains: await customDomains(api, app, alias),
		...(environment.roleArn ? { roleArn: environment.roleArn } : {}),
	};
}

/**
 * Look up what the stack needs to know about each site's environment before
 * it deploys: the URL, the custom domains routed to it and its role. Checked
 * on every deploy, so a cached value never outlives what Amplify says. Writes
 * what changed to `cdk.context.json` and returns whether anything did (then
 * the app is synthesized again). An environment the stack creates that
 * doesn't exist yet has nothing to find; one that must exist (preview, an
 * existing app) stops the deploy before CloudFormation runs.
 */
export async function lookUpSites(
	sites: AmplifySiteMetadata[],
	projectRoot: string,
	apiFor: (region: string) => SiteApi,
): Promise<boolean> {
	let changed = false;
	for (const site of sites) {
		// Synthesized without an account: nothing can be recorded for it (see AmplifyHosting).
		if (!site.account || !site.contextKey) continue;
		const found = await environmentContext(apiFor(site.region), site.app, site.environment);
		if (!found) {
			if (site.mustExist) throw new Error(missingEnvironment(site));
			// Gone (deleted elsewhere): what was cached for it must not stay trusted. Without it the API
			// trusts only the placeholder origin until the environment's next site deploy.
			changed = removeSiteContext(projectRoot, site.contextKey) || changed;
			continue;
		}
		changed = writeSiteContext(projectRoot, site.contextKey, found) || changed;
	}
	return changed;
}

/**
 * Record what the deploy learned about an environment in `cdk.context.json`.
 * Returns whether the file changed. Other keys are kept; `domains`, when
 * given, replaces the recorded list, and a `url` key that is present but empty
 * (the environment has no alias) removes the recorded URL.
 */
/** Whether `cdk.context.json` holds the environment's URL under `key`: this project deployed the site. */
export function contextRecords(projectRoot: string, key: string): boolean {
	const path = join(projectRoot, 'cdk.context.json');
	if (!key || !existsSync(path)) return false;
	try {
		return !!((JSON.parse(readFileSync(path, 'utf-8')) as Record<string, AmplifySiteContext | undefined>)[key]?.url);
	} catch {
		return false;
	}
}

export function writeSiteContext(projectRoot: string, key: string, value: AmplifySiteContext): boolean {
	// A key without an account would be trusted by any account's synth.
	if (!key || key.includes(':unknown-account:')) return false;
	const path = join(projectRoot, 'cdk.context.json');
	const context = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>) : {};
	const before = (context[key] ?? {}) as AmplifySiteContext;
	const next: AmplifySiteContext = {
		...before,
		...(value.url ? { url: value.url } : {}),
		...(value.roleArn ? { roleArn: value.roleArn } : {}),
		...(value.domains ? { domains: [...value.domains].sort() } : {}),
	};
	if (!next.domains?.length) delete (next as { domains?: string[] }).domains;
	if ('url' in value && !value.url) delete (next as { url?: string }).url;
	if (JSON.stringify(sortedKeys(before)) === JSON.stringify(sortedKeys(next))) return false;
	context[key] = next;
	writeContext(path, context);
	return true;
}

/** Remove what the deploy recorded about an environment (its app was deleted with the stack). Returns whether the file changed. */
export function removeSiteContext(projectRoot: string, key: string): boolean {
	const path = join(projectRoot, 'cdk.context.json');
	if (!existsSync(path)) return false;
	const context = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
	if (!(key in context)) return false;
	delete context[key];
	writeContext(path, context);
	return true;
}

function writeContext(path: string, context: Record<string, unknown>): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(context, null, 2)}\n`);
	renameSync(tmp, path);
}

function sortedKeys(o: object): [string, unknown][] {
	return Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
}
