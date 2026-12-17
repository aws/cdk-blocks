// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AmplifyHosting`: host the site on AWS Amplify. A sibling of `Hosting`,
 * used in its place in `index.cdk.ts`:
 *
 * ```ts
 * import { AmplifyHosting } from 'aws-cdk-blocks/cdk';
 * new AmplifyHosting(blocksStack, 'Hosting', { root: join(__dirname, '..'), api: blocksStack });
 * ```
 *
 * The stack declares what CloudFormation can model: the Amplify app with its
 * production and preview environments (`CfnApp`), or a custom environment
 * (`CfnEnvironment`), an IAM role for each, and the environment's variables
 * (`BLOCKS_API_URL` from the API's URL). CloudFormation has no resource for a
 * deployment, so the site is deployed by `npm run deploy` after `cdk deploy`
 * succeeds: it uploads the source, Amplify builds it, and the deploy prints the
 * URL. This construct records the site's settings in the stack (the
 * `AmplifySite` output) for that step to read. See `scripts/amplify-site.ts`.
 *
 * The environment's URL exists only once its first deployment does.
 * `npm run deploy` looks it up before each synth, with the custom domains
 * routed to the environment, and caches them in `cdk.context.json` (only a
 * pipeline that runs `cdk deploy` alone needs the file committed). At synth
 * they are plain strings: the API's trusted origin (`BLOCKS_PUBLIC_ORIGIN`,
 * when the site serves the API on its own origin: the custom domain when
 * there is one), its CORS origins, and a CORS rule on each FileBucket in the
 * stack. On an environment's first deploy, `npm run deploy` deploys the stack
 * again once the URL is known, still within the one command.
 *
 * Why a sibling and not a front door on `Hosting`: every `Hosting` front door
 * routes to the assets bucket and server compute `Hosting` creates. Amplify
 * brings its own build, CDN and compute.
 *
 * Built on the L1s in `aws-cdk-lib/aws-amplifygen3` (aws-cdk-lib 2.279.0 and
 * later), loaded only when an `AmplifyHosting` is constructed, so the `cdk`
 * entry point that exports it keeps the package's older aws-cdk-lib floor.
 * Keep that import lazy: a static import would raise the floor for every app.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import type * as amplifygen3 from 'aws-cdk-lib/aws-amplifygen3';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { getComputes } from '../cdk/compute/compute-registry.js';
import { appendSharedConfigList, registerSharedConfig } from '../cdk/config-registry.js';
import { resolveAppIdentity, tagAppResources } from '../cdk/app-identity.js';
import { coverHosting, snapshotForHosting } from '../cdk/blocks-roles.js';
import { findBackendRoot, isBlocksBackendRoot } from '../cdk/root-registry.js';
import type { BlocksStackApi } from '../hosting.js';
import { AMPLIFY_REGIONS, SKIP_REGION_CHECK_CONTEXT } from './regions.js';
import {
	type AmplifySiteContext,
	type AmplifySiteMetadata,
	type AmplifySiteSpec,
	SITE_METADATA_TYPE,
	SITE_ORIGIN,
	SITE_OUTPUT_ID,
	siteContextKey,
} from './site-spec.js';

/** The two environments every Amplify app has, declared inside the app. */
export type AmplifyPrescribedEnvironment = 'production' | 'preview';

/** What the site deploy does when the live deployment isn't the one this stack deployed last. */
export type OnExternalDeployment = 'fail' | 'deploy';

export interface AmplifyHostingProps {
	/** The site's directory: the Next.js (or other framework) app, with its `amplify.jsonc`. Uploaded as the site source. */
	readonly root: string;
	/** The backend the site calls. Its API URL becomes `BLOCKS_API_URL`, and its origin checks get the site's URL. */
	readonly api?: BlocksStackApi;
	/** The Amplify app's name. Changing it replaces the app. @default `name` in `<root>/amplify.jsonc` */
	readonly appName?: string;
	/**
	 * The environment this stack deploys the site to. One stack per environment:
	 * - `'production'`: this stack owns the Amplify app, with production and
	 *   preview declared inside it (CloudFormation only allows them there).
	 * - `'preview'`: the app must exist (deploy the production stack first). This
	 *   stack sets only preview's variables, and the deploy step deploys its site.
	 * - any other name: a custom environment that this stack owns, in the app
	 *   the production stack owns. Custom environments need the Amplify Pro plan.
	 * @default 'production'
	 */
	readonly environment?: AmplifyPrescribedEnvironment | (string & {});
	/**
	 * The Amplify app already exists, created outside the stack (for example
	 * with `aws amplifygen3 create`). The stack then declares nothing on the
	 * app: the deploy step sets this environment's variables through the
	 * Amplify API and deploys its site. Its first deploy replaces the site that
	 * is live; after that, `onExternalDeployment` applies. The environment
	 * keeps its role, Git settings and permission mode, so grants to `role`
	 * add nothing: change that role in IAM. `npm run destroy` removes only the
	 * variables the stack set, and the app keeps serving its site.
	 * @default false
	 */
	readonly existingApp?: boolean;
	/** More variables for that environment. Values may be tokens. They are plaintext: don't put secrets here. */
	readonly variables?: Record<string, string>;
	/**
	 * How much of its role the site's server code may use. `FULL` is safe here
	 * because the stack creates the role with only what you grant it.
	 * Applies to the environments this stack declares.
	 * @default 'FULL'
	 */
	readonly permissionMode?: 'FULL' | 'SCOPED';
	/**
	 * What the site deploy does when the live deployment is not the one this
	 * stack deployed last: someone rolled back in Amplify, or deployed with the
	 * CLI, a Git push or the console. `'fail'` stops before the site changes;
	 * `'deploy'` replaces it with a warning. The backend is deployed either way.
	 * @default 'fail'
	 */
	readonly onExternalDeployment?: OnExternalDeployment;
	/**
	 * Whether Git pushes and pull requests may deploy to the environments this
	 * stack declares. By default they can't: the stack declares each
	 * environment's Git source with no trigger events (production tracks
	 * `main`, preview every other branch, a custom environment its own name),
	 * whether or not a repository is connected. Set `true` to leave the
	 * environments' Git settings to the CLI and console. Has no effect with
	 * `existingApp`, whose Git settings the stack doesn't declare.
	 * @default false
	 */
	readonly allowGitDeploys?: boolean;
	/**
	 * Whether the site serves the API on its own origin, by rewriting
	 * `/cdk-blocks/*` to it (as `withBlocks()` does). Then the site's URL is the
	 * API's public origin (sign-in redirects and cookies use it); otherwise the
	 * API keeps its own, and the site's URL is only an allowed CORS origin.
	 * @default detected: true when the site's `next.config.*` calls `withBlocks(` (without `sameOrigin: false`) or has a `'/cdk-blocks/...'` path
	 */
	readonly sameOriginApi?: boolean;
	/**
	 * More origins the API and the FileBuckets trust for this site, beside its
	 * `*.amplify.app` URL and the custom domains routed to its environment,
	 * which are found by themselves. For example a domain served through
	 * another CDN. Each is `https://` and a host.
	 */
	readonly origins?: string[];
	/** Extra paths left out of the source upload, in gitignore syntax (`node_modules`, `.next`, `cdk.out`, credentials and others always are). */
	readonly exclude?: string[];
	/**
	 * What happens to the Amplify app (or the custom environment), the
	 * environments' roles and their policies when they leave the stack: on
	 * `npm run destroy`, when `AmplifyHosting` is removed, and when a new
	 * `appName` replaces the app. By default they are kept: an app can hold
	 * environments other stacks deploy (preview, custom environments), and
	 * deleting the app deletes all of them. The kept app keeps serving its
	 * site; `npm run destroy` prints the command that deletes it. The next
	 * deploy of the same app fails on the kept app until it is deleted.
	 *
	 * `RemovalPolicy.DESTROY` deletes them with the stack, site included, as
	 * `npm run destroy` deletes a `Hosting` site. Use it only when the app has
	 * a single environment: a rename, a removal or a destroy then deletes the
	 * app with every environment in it, whichever stack deployed them.
	 * @default RemovalPolicy.RETAIN
	 */
	readonly removalPolicy?: cdk.RemovalPolicy;
}

const require = createRequire(import.meta.url);

/** Every site's origins and public origin per Blocks backend, so the computes' variable names all of them (see below). */
const SITE_ORIGINS = new WeakMap<object, { origins: string[]; publicOrigin?: string }[]>();

/** The role ARN a preview or existing-app stack uses until the environment's role is in cdk.context.json. */
const UNKNOWN_ROLE = 'amplify-environment-role-not-yet-known';

/** The L1s, loaded here so an older aws-cdk-lib gets a clear error instead of a module-not-found. */
function loadL1(): typeof amplifygen3 {
	try {
		return require('aws-cdk-lib/aws-amplifygen3') as typeof amplifygen3;
	} catch (error) {
		let version = 'unknown';
		try {
			version = (require('aws-cdk-lib/package.json') as { version: string }).version;
		} catch {
			// Reported as unknown.
		}
		throw new Error(
			`AmplifyHosting needs aws-cdk-lib 2.279.0 or later, which has aws-cdk-lib/aws-amplifygen3; this app has ${version}. ` +
				'Run: npm install aws-cdk-lib@^2.279.0',
			{ cause: error },
		);
	}
}

export class AmplifyHosting extends Construct implements iam.IGrantable {
	/**
	 * The environment's URL, e.g. `https://my-app.amplify.app`, from
	 * `cdk.context.json`; empty until the environment's first site deploy has
	 * recorded it.
	 */
	readonly url: string;
	/** Every origin the API and the FileBuckets trust for the site: its URL, its custom domains and `origins`. */
	readonly origins: string[];
	/** The Amplify app's ARN. */
	readonly appArn: string;
	readonly appName: string;
	/** The environment this stack deploys to. */
	readonly environmentName: string;
	/**
	 * The deployed environment's IAM role. Grant to it to give the site's server
	 * code AWS access. On a preview stack it is the role the production stack
	 * created for preview, read from Amplify into `cdk.context.json`. With
	 * `existingApp`, the role the environment already has, which the stack
	 * doesn't change (grants add nothing).
	 */
	readonly role: iam.IRole;
	readonly grantPrincipal: iam.IPrincipal;
	private readonly variables: Record<string, string>;

	constructor(scope: Construct, id: string, props: AmplifyHostingProps) {
		super(scope, id);
		const stack = cdk.Stack.of(this);
		// What the stack and stage hold before this construct adds anything: the roles it adds are
		// covered by the backend's permissions boundary, app tag and trust check, as Hosting's are.
		const childrenBefore = snapshotForHosting(this);
		const region = stack.region;
		if (cdk.Token.isUnresolved(region)) {
			throw new Error('AmplifyHosting: the stack needs an explicit env.region, the Region of the Amplify app.');
		}
		if (!AMPLIFY_REGIONS.includes(region) && this.node.tryGetContext(SKIP_REGION_CHECK_CONTEXT) !== true) {
			throw new Error(
				`AmplifyHosting: Amplify's CloudFormation types aren't available in ${region}. Use one of ${AMPLIFY_REGIONS.join(', ')}. ` +
					`If Amplify has launched in ${region} since, set the context value "${SKIP_REGION_CHECK_CONTEXT}": true in cdk.json.`,
			);
		}
		refuseWorkspaceMember(props.root);
		const L1 = loadL1();
		const appName = props.appName ?? readAppName(props.root);
		const environment = props.environment ?? 'production';
		const existingApp = props.existingApp ?? false;
		this.appName = appName;
		this.environmentName = environment;
		const permissionMode = props.permissionMode ?? 'FULL';
		const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
		const onExternalDeployment = props.onExternalDeployment ?? 'fail';
		if (props.allowGitDeploys && onExternalDeployment === 'fail') {
			cdk.Annotations.of(this).addWarningV2(
				'@aws-cdk-blocks/core:AmplifyGitDeploysStopSiteDeploys',
				"allowGitDeploys is true and onExternalDeployment is 'fail': every Git deploy makes the next site deploy stop. Set onExternalDeployment: 'deploy' to let the stack's version win.",
			);
		}
		for (const origin of props.origins ?? []) {
			if (cdk.Token.isUnresolved(origin) || !SITE_ORIGIN.test(origin)) {
				throw new Error(`AmplifyHosting: origins must be https:// and a host, like https://www.example.com; got ${JSON.stringify(origin)}.`);
			}
		}
		// `npm run deploy` deploys the sites of the stack that holds the Blocks backend (its `ApiUrl` output).
		if (props.api && isBlocksBackendRoot(props.api) && cdk.Stack.of(props.api) !== stack) {
			throw new Error(
				`AmplifyHosting: ${this.node.path} is in the stack ${stack.stackName}, but its api is in ${cdk.Stack.of(props.api).stackName}. ` +
					'npm run deploy deploys only the sites in the Blocks backend\'s stack: declare AmplifyHosting in that stack.',
			);
		}
		this.node.addValidation({
			validate: () =>
				stack.node.findAll().some((c) => isBlocksBackendRoot(c))
					? []
					: [
							`AmplifyHosting: the stack ${stack.stackName} has no Blocks backend. npm run deploy deploys only the sites in the Blocks backend's stack: declare AmplifyHosting in that stack.`,
						],
		});

		// What the deploy step learned about the environment, from cdk.context.json.
		// The key names the account: the stack's, or the one the CDK CLI resolved
		// from the credentials (CDK_DEFAULT_ACCOUNT) for an environment-agnostic stack.
		const account = cdk.Token.isUnresolved(stack.account) ? process.env.CDK_DEFAULT_ACCOUNT : stack.account;
		// Without an account (a synth with no credentials, and no env.account) no recorded value can be
		// used: one for another account must never be trusted. The API then refuses the site's requests.
		const contextKey = account ? siteContextKey(account, region, appName, environment) : '';
		if (!account) {
			cdk.Annotations.of(this).addWarningV2(
				'@aws-cdk-blocks/core:AmplifyNoAccount',
				`AmplifyHosting: no AWS account is known at synth (no credentials, and the stack has no env.account), so the site's recorded URL isn't used and the API in this template refuses the site's requests. ` +
					'Synthesize with credentials for the stack\'s account (npm run deploy does), or set env.account on the stack.',
			);
		}
		const known = (contextKey ? (this.node.tryGetContext(contextKey) ?? {}) : {}) as AmplifySiteContext;
		const url = typeof known.url === 'string' && SITE_ORIGIN.test(known.url) ? known.url : '';
		const domains = (Array.isArray(known.domains) ? known.domains : []).filter((d) => typeof d === 'string' && SITE_ORIGIN.test(d));
		this.url = url;
		const origins = [...new Set([...(url ? [url] : []), ...domains, ...(props.origins ?? [])])];
		this.origins = origins;

		// Git pushes and pull requests deploy outside the stack. Unless allowed,
		// the stack declares each environment's Git source with no triggers, which
		// works whether or not a repository is connected.
		const noGitDeploys = (branches: string[]) =>
			props.allowGitDeploys ? undefined : { gitSource: { branchMatchPatterns: branches, deploymentTriggerEvents: [] } };

		const apiUrl = props.api ? (props.api.publicApiUrl ?? props.api.apiUrl) : undefined;
		this.variables = {
			...(apiUrl ? { BLOCKS_API_URL: apiUrl } : {}),
			BLOCKS_PLATFORM_ENV: environment,
			...props.variables,
		};
		const declaredVariables = cdk.Lazy.any({
			produce: () =>
				Object.entries(this.variables).map(([key, value]) => ({ key, value, type: 'PLAINTEXT', scope: 'ALL' })),
		});
		// The roles' construct ids name the app: a new appName gets new roles, and
		// the kept old app (RETAIN) keeps its own, which still trust it.
		const appTag = createHash('sha256').update(appName).digest('hex').slice(0, 8);

		// Who owns what, with one stack per environment:
		// - the production stack owns the app, production and preview (inline),
		//   both roles, and production's variables. CloudFormation removes only
		//   the variables it declared and no longer does (verified live), so
		//   variables set with `aws amplifygen3 var set` stay;
		// - the preview stack declares nothing on the app; the deploy step sets
		//   preview's variables;
		// - a custom environment's stack owns that environment, its role and its
		//   variables, as production's does;
		// - with existingApp, the stack declares nothing on the app, and the
		//   deploy step sets this environment's variables.
		let role: iam.IRole;
		let appArn = `arn:${stack.partition}:amplifygen3:${region}:${stack.account}:app/${appName}`;
		const notYetKnown = `arn:${stack.partition}:iam::${stack.account}:role/${UNKNOWN_ROLE}`;
		if (existingApp) {
			// The role the app was created with, read from Amplify by the deploy step into cdk.context.json.
			role = iam.Role.fromRoleArn(this, 'Role', known.roleArn ?? notYetKnown, { mutable: false });
		} else if (environment === 'production') {
			const roles = {
				production: this.environmentRole('production', appName, appTag),
				preview: this.environmentRole('preview', appName, appTag),
			};
			role = roles.production;
			const app = new L1.CfnApp(this, 'App', {
				appName,
				productionEnvironment: {
					environmentRoleArn: roles.production.roleArn,
					environmentRolePermissionMode: permissionMode,
					environmentVariables: declaredVariables,
					sourceConfig: noGitDeploys(['main']),
				},
				previewEnvironment: {
					environmentRoleArn: roles.preview.roleArn,
					environmentRolePermissionMode: permissionMode,
					sourceConfig: noGitDeploys(['*', '!main']),
				},
			});
			// Both the deletion and the replacement policy: a destroy, a removal and a new appName all
			// keep the app by default, with preview and the custom environments other stacks own in it.
			app.applyRemovalPolicy(removalPolicy);
			acknowledgeUnknownType(app);
			// The roles and their policies too: the kept app's environments still run as these roles.
			for (const r of Object.values(roles)) keepWithRole(r, removalPolicy);
			appArn = app.attrAppArn;
		} else if (environment === 'preview') {
			// The role the production stack created for preview, read from Amplify by the deploy step.
			// Until it is known (a pipeline's first cdk deploy, before --site-only records it), grants
			// to it are left out rather than attached to a role that doesn't exist.
			role = iam.Role.fromRoleArn(this, 'previewRole', known.roleArn ?? notYetKnown, { mutable: !!known.roleArn });
			if (!known.roleArn) {
				cdk.Annotations.of(this).addWarningV2(
					'@aws-cdk-blocks/core:AmplifyPreviewRoleNotKnown',
					"AmplifyHosting: preview's role isn't in cdk.context.json yet, so grants to site.role are left out of this template. " +
						'npm run deploy looks it up before synth; a pipeline gets it from its first cdk-blocks deploy --site-only, which records it: commit cdk.context.json and deploy again.',
				);
			}
		} else {
			const envRole = this.environmentRole(environment, appName, appTag);
			role = envRole;
			const env = new L1.CfnEnvironment(this, 'Environment', {
				appName,
				environmentName: environment,
				environmentRoleArn: envRole.roleArn,
				environmentRolePermissionMode: permissionMode,
				environmentVariables: declaredVariables,
				sourceConfig: noGitDeploys([environment]),
			});
			env.applyRemovalPolicy(removalPolicy);
			acknowledgeUnknownType(env);
			keepWithRole(envRole, removalPolicy);
		}
		this.role = role;
		this.grantPrincipal = role;
		this.appArn = appArn;
		// A placeholder role takes no grants (it is immutable), but an explicit iam.Policy or
		// ManagedPolicy names it in its Roles itself: leave it out there too, or cdk deploy fails.
		if ((existingApp || environment === 'preview') && !known.roleArn) leaveOutUnknownRole(this, stack);

		if (props.api) {
			// Each origin is added to the API's list, so two sites on one API both keep theirs.
			const configOwner = isBlocksBackendRoot(props.api) ? props.api : this;
			if (!origins.length) {
				// Before the environment's first site deploy its URL is unknown. With no
				// hosting origin at all the API would accept any Origin, so register one
				// that matches nothing: cross-origin calls fail closed (403) until the
				// deploy records the URL and deploys the stack again.
				appendSharedConfigList(configOwner, 'CORS_HOSTING_ORIGINS', unknownOrigin(appName, environment));
			}
			for (const origin of origins) appendSharedConfigList(configOwner, 'CORS_HOSTING_ORIGINS', origin);
			// The origin sign-in redirects and cookies use: a custom domain when there is one.
			const publicOrigin = domains[0] ?? url;
			const sameOrigin = !!publicOrigin && (props.sameOriginApi ?? rewritesApi(props.root));
			if (sameOrigin) {
				props.api.publishPublicOrigin?.();
				registerSharedConfig(configOwner, 'BLOCKS_PUBLIC_ORIGIN', publicOrigin);
			}
			// The computes load that config only when they start, from S3; a running one
			// (the site's first build warmed it) keeps what it loaded. The origins as a
			// variable on each compute make the deploy that records them start fresh ones.
			// Every site's origins, not this one's: two sites on one API each change it. With the public
			// origin of each, which can change while the set of origins doesn't (a custom domain in
			// `origins` becomes active and replaces the amplify.app URL as the public origin).
			if (isBlocksBackendRoot(props.api)) {
				const all = SITE_ORIGINS.get(props.api) ?? [];
				all.push({ origins, ...(sameOrigin ? { publicOrigin } : {}) });
				SITE_ORIGINS.set(props.api, all);
				const value = siteUrlVariable(all);
				if (value) for (const compute of getComputes(props.api)) compute.setEnv('BLOCKS_AMPLIFY_SITE_URL', value);
			}
		}

		// FileBuckets get the site's origins in their CORS rules, so the site can
		// use presigned URLs. Collected at synth, so FileBuckets declared after
		// this construct count too. The rule's ID names the app and environment,
		// so two sites in one stack each keep their own rule.
		if (origins.length) {
			const ruleId = corsRuleId(appName, environment);
			let added = false;
			cdk.Aspects.of(this).add({
				visit: (node) => {
					if (node !== this || added) return;
					added = true;
					for (const bucket of fileBuckets(stack)) addSiteCorsRule(bucket, ruleId, origins);
				},
			});
		}

		// The site's settings, for the deploy step after `cdk deploy`.
		// The account only when the stack pins one: the site step refuses other credentials then. A stack
		// without one deploys to the credentials' own account, so there is nothing to compare.
		const pinned = !cdk.Token.isUnresolved(stack.account);
		const spec: AmplifySiteSpec = {
			v: 1,
			...(pinned ? { account: stack.account } : {}),
			region,
			app: appName,
			environment,
			root: relative(process.cwd(), resolve(props.root)).split(sep).join('/') || '.',
			exclude: props.exclude ?? [],
			onExternalDeployment,
			allowGitDeploys: props.allowGitDeploys ?? false,
			existingApp,
			kept: !existingApp && environment !== 'preview' && removalPolicy !== cdk.RemovalPolicy.DESTROY,
			manageVariables: existingApp || environment === 'preview',
			variables: this.variables,
			contextKey,
			url,
			domains,
		};
		new cdk.CfnOutput(this, SITE_OUTPUT_ID, {
			value: cdk.Lazy.string({ produce: () => stack.toJsonString({ ...spec, variables: sortKeys(this.variables) }) }),
			description: 'CDK Blocks: the Amplify site deployed after the stack (read by npm run deploy).',
		});
		const metadata: AmplifySiteMetadata = {
			...(account ? { account } : {}),
			...(pinned ? { accountPinned: true } : {}),
			region,
			app: appName,
			environment,
			contextKey,
			mustExist: existingApp || environment === 'preview',
			existingApp,
			kept: !existingApp && environment !== 'preview' && removalPolicy !== cdk.RemovalPolicy.DESTROY,
		};
		this.node.addMetadata(SITE_METADATA_TYPE, metadata);
		// `HostingUrl`, as `Hosting` names it, so the deploy and sandbox scripts print the site's URL once known.
		if (url) new cdk.CfnOutput(this, 'HostingUrl', { value: domains[0] ?? url });

		// The roles count as the fronted backend's, as Hosting's do (see cdk/blocks-roles.ts).
		const owner = props.api && isBlocksBackendRoot(props.api) ? props.api : findBackendRoot(this);
		coverHosting(this, owner, childrenBefore, []);
		// The app tag on the roles, which a shared platform's boundary and execution policy scope by. Not
		// on the Amplify app and environments: their tagging isn't verified with Amplify yet.
		const appIdentity = owner ? resolveAppIdentity(owner) : undefined;
		if (appIdentity) tagAppResources(this.node.findAll().filter((c) => c instanceof iam.Role), appIdentity.id);
	}

	/** Add a variable to the deployed environment. A change redeploys the site. */
	addVariable(key: string, value: string): void {
		this.variables[key] = value;
	}

	/** The IAM role an environment runs as: Amplify's trust policy, plus its own log groups. */
	private environmentRole(env: string, appName: string, appTag: string): iam.Role {
		const stack = cdk.Stack.of(this);
		// Without these, builds succeed but Amplify never creates the build's log group.
		// This environment's own groups (`/aws/amplifygen3/<app>/<env>/...`: runtime,
		// access and database logs), so preview's code can't write production's logs,
		// and the app's build log group, `/aws/amplifygen3/<app>/build`, which Amplify
		// names per app with one stream per deployment (both verified live). On the
		// build group, no retention change: an environment's code can't shorten the
		// other environments' build logs. Amplify names a build's stream after its
		// deployment id, which isn't known in advance, so any environment can still
		// write to that group's streams. Not the L1's log group attributes:
		// CloudFormation refuses the stack when one names a log configuration that
		// isn't enabled (preview's access logs, and both database logs on an app
		// without a backend, verified live), and the pattern already covers the
		// access log group. An inline policy, part of the role's own resource, so
		// the environment depends on the role alone.
		const groupArn = (name: string) => `arn:${stack.partition}:logs:${stack.region}:${stack.account}:log-group:/aws/amplifygen3/${appName}/${name}`;
		const own = groupArn(`${env}/*`);
		const build = groupArn('build');
		const logs = new iam.PolicyDocument({
			statements: [
				new iam.PolicyStatement({
					actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams', 'logs:PutRetentionPolicy'],
					resources: [own, `${own}:*`],
				}),
				new iam.PolicyStatement({
					actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
					resources: [build, `${build}:*`],
				}),
			],
		});
		return new iam.Role(this, `${env}Role${appTag}`, {
			assumedBy: new iam.ServicePrincipal('amplifygen3.amazonaws.com', {
				conditions: {
					StringEquals: { 'aws:SourceAccount': stack.account },
					ArnEquals: {
						'aws:SourceArn': `arn:${stack.partition}:amplifygen3:${stack.region}:${stack.account}:app/${appName}/environment/${env}`,
					},
				},
			}),
			inlinePolicies: { logs },
		});
	}
}

/**
 * Give a role and the policies CDK creates on it the removal policy: the
 * inline policy is part of the role's resource; the grants' `DefaultPolicy`
 * and the `OverflowPolicy<n>` managed policies CDK splits a large one into
 * are resources of their own. A kept role keeps what was granted to it.
 * Applied at synth, after the grants and the split.
 */
function keepWithRole(role: iam.Role, removalPolicy: cdk.RemovalPolicy): void {
	role.applyRemovalPolicy(removalPolicy);
	cdk.Aspects.of(role).add({
		visit: (node) => {
			if (node.node.scope !== role || !(node.node.id === 'DefaultPolicy' || /^OverflowPolicy\d+$/.test(node.node.id))) return;
			(node as iam.Policy | iam.ManagedPolicy).applyRemovalPolicy(removalPolicy);
		},
	});
}

/**
 * Take the placeholder role out of every `AWS::IAM::Policy` and
 * `AWS::IAM::ManagedPolicy` in the stack that names it in `Roles`, with a
 * warning; a policy left attached to nothing is removed. Applied once, at synth.
 */
function leaveOutUnknownRole(site: AmplifyHosting, stack: cdk.Stack): void {
	let done = false;
	cdk.Aspects.of(site).add({
		visit: (node) => {
			if (node !== site || done) return;
			done = true;
			for (const c of stack.node.findAll()) {
				if (!cdk.CfnResource.isCfnResource(c)) continue;
				const type = c.cfnResourceType;
				if (type !== 'AWS::IAM::Policy' && type !== 'AWS::IAM::ManagedPolicy') continue;
				const policy = c as iam.CfnPolicy | iam.CfnManagedPolicy;
				const roles = stack.resolve(policy.roles) as unknown[] | undefined;
				if (!roles?.includes(UNKNOWN_ROLE)) continue;
				const kept = roles.filter((r) => r !== UNKNOWN_ROLE);
				const attached = kept.length || (stack.resolve(policy.users) as unknown[] | undefined)?.length || (stack.resolve(policy.groups) as unknown[] | undefined)?.length;
				const owner = c.node.scope ?? c;
				cdk.Annotations.of(owner).addWarningV2(
					'@aws-cdk-blocks/core:AmplifyRoleNotKnownPolicy',
					`AmplifyHosting: ${owner.node.path} names site.role, which isn't in cdk.context.json yet, so it is left out of that policy` +
						`${!attached && type === 'AWS::IAM::Policy' ? ', and the policy, attached to nothing else, out of the template' : ''}. ` +
						'npm run deploy looks the role up before synth; a pipeline gets it from its first cdk-blocks deploy --site-only, which records it: commit cdk.context.json and deploy again.',
				);
				if (!attached && type === 'AWS::IAM::Policy') c.node.scope?.node.tryRemoveChild(c.node.id);
				else policy.roles = kept.length ? (kept as string[]) : undefined;
			}
		},
	});
}

/**
 * `BLOCKS_AMPLIFY_SITE_URL`: every site's origins, then the public origins,
 * so a change of either starts fresh computes. Empty when there is nothing.
 */
export function siteUrlVariable(sites: { origins: string[]; publicOrigin?: string }[]): string {
	const origins = [...new Set(sites.flatMap((s) => s.origins))].sort();
	if (!origins.length) return '';
	const publicOrigins = [...new Set(sites.flatMap((s) => (s.publicOrigin ? [s.publicOrigin] : [])))].sort();
	return `${origins.join(',')}${publicOrigins.length ? `;public=${publicOrigins.join(',')}` : ''}`;
}

/**
 * CDK's template validation doesn't know the `AWS::AmplifyGen3::*` types yet,
 * and warns on each one; CloudFormation has them in the Regions this
 * construct allows (see `regions.ts`).
 */
function acknowledgeUnknownType(resource: Construct): void {
	cdk.Validations.of(resource).acknowledge({
		id: 'CloudFormation-Validate::F3006',
		reason: "CloudFormation has the AWS::AmplifyGen3 types in the Regions AmplifyHosting allows; CDK's validation schema doesn't list them yet.",
	});
}

/**
 * The ID of the CORS rule a site adds to FileBuckets, unique per app and
 * environment: names alone can't be joined unambiguously (`shop-web` + `blue`,
 * `shop` + `web-blue`), so a hash of the pair ends it (S3 allows 255 characters).
 */
export function corsRuleId(appName: string, environment: string): string {
	const hash = createHash('sha256').update(`${appName}\0${environment}`).digest('hex').slice(0, 12);
	return `cdk-blocks-amplify-${`${appName}-${environment}`.slice(0, 200)}-${hash}`;
}

/** An origin no browser sends (`.invalid` is reserved, RFC 2606): the API's allowlist before the site's URL is known. */
export function unknownOrigin(appName: string, environment: string): string {
	return `https://${environment}.${appName}.invalid`;
}

/** S3's limit on CORS rules per bucket. */
const MAX_CORS_RULES = 100;

/** Add the site's rule to a FileBucket, after the bucket's own rules. */
function addSiteCorsRule(bucket: s3.Bucket, id: string, origins: string[]): void {
	// The rules the bucket was declared with (`corsRules`), read before adding ours.
	const cfn = bucket.node.defaultChild as s3.CfnBucket;
	const resolved = cdk.Stack.of(bucket).resolve(cfn.corsConfiguration) as { corsRules?: { id?: string }[] } | undefined;
	const existing = resolved?.corsRules ?? [];
	if (existing.some((r) => r.id === id)) {
		throw new Error(`AmplifyHosting: FileBucket ${bucket.node.path} has a CORS rule with the ID ${id}, which the Amplify site uses. Rename that rule.`);
	}
	if (existing.length >= MAX_CORS_RULES) {
		throw new Error(
			`AmplifyHosting: FileBucket ${bucket.node.path} already has ${existing.length} CORS rules, S3's limit, so the Amplify site's rule doesn't fit. Remove one.`,
		);
	}
	bucket.addCorsRule({
		id,
		allowedOrigins: origins,
		allowedMethods: ['GET', 'PUT', 'HEAD'] as s3.HttpMethods[],
		allowedHeaders: ['*'],
		exposedHeaders: ['ETag'],
		maxAge: 3000,
	});
}

/**
 * The buckets FileBuckets in the stack create: a construct's child `bucket`
 * that is its `bucket` property. A FileBucket that wraps an existing bucket
 * holds an imported bucket, which is not an `s3.Bucket`, and is left alone.
 */
function fileBuckets(stack: cdk.Stack): s3.Bucket[] {
	return stack.node.findAll().filter((c): c is s3.Bucket => {
		const parent = c.node.scope as { bucket?: unknown } | undefined;
		if (c.node.id !== 'bucket' || parent?.bucket !== c) return false;
		// Not instanceof: an app can load another copy of aws-cdk-lib.
		const child = c.node.defaultChild;
		return cdk.CfnResource.isCfnResource(child) && child.cfnResourceType === 'AWS::S3::Bucket';
	});
}

const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts', 'next.config.mts'];

/**
 * Whether the site's Next.js config rewrites `/cdk-blocks/*` to the API:
 * `withBlocks(` is called without `sameOrigin: false`, or the config has a
 * `'/cdk-blocks/...'` path. Exported for tests.
 */
export function rewritesApi(root: string): boolean {
	for (const f of NEXT_CONFIGS) {
		const path = join(root, f);
		if (!existsSync(path)) continue;
		const text = stripComments(readFileSync(path, 'utf-8'));
		if (/['"`]\/cdk-blocks\//.test(text)) return true;
		if (/withBlocks\s*\(/.test(text)) return !/(?:\bsameOrigin|(["'`])sameOrigin\1)\s*:\s*false\b/.test(text);
	}
	return false;
}

/**
 * Refuse a site in an npm or pnpm workspace: one with no package-lock.json of
 * its own under a parent directory whose package.json has `workspaces`, or
 * whose `pnpm-workspace.yaml` (the nearest one) lists packages. Both keep a
 * workspace's lockfile at its root, and Amplify runs `npm ci` in the uploaded
 * site directory, which fails without one. As create-blocks-app, but without
 * matching the globs: a site with no package-lock.json fails `npm ci` either way.
 */
function refuseWorkspaceMember(root: string): void {
	const site = resolve(root);
	if (existsSync(join(site, 'package-lock.json'))) return;
	for (let dir = dirname(site); ; dir = dirname(dir)) {
		const pkgPath = join(dir, 'package.json');
		if (existsSync(pkgPath)) {
			let workspaces: unknown;
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { workspaces?: unknown };
				workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces as { packages?: unknown })?.packages;
			} catch {
				workspaces = undefined;
			}
			if (Array.isArray(workspaces) && workspaces.length) {
				throw new Error(
					`AmplifyHosting: the site ${site} has no package-lock.json, and is inside the npm workspace ${dir}. Amplify installs ` +
						"the site with npm ci in its own directory, which needs the site's own package-lock.json, and npm keeps a workspace's " +
						'lockfile at the workspace root. Move the site out of the workspace.',
				);
			}
		}
		if (dirname(dir) === dir) break;
	}
	// The same for a pnpm workspace (its lockfile is at its root too): the nearest pnpm-workspace.yaml
	// from the site up, the one pnpm reads, when it is above the site and has a packages list.
	if (existsSync(join(site, 'pnpm-workspace.yaml'))) return;
	for (let dir = dirname(site); ; dir = dirname(dir)) {
		const yamlPath = join(dir, 'pnpm-workspace.yaml');
		if (existsSync(yamlPath)) {
			if (/^["']?packages["']?\s*:/m.test(readFileSync(yamlPath, 'utf-8'))) {
				throw new Error(
					`AmplifyHosting: the site ${site} has no package-lock.json, and is inside the pnpm workspace ${dir}. Amplify installs ` +
						"the site with npm ci in its own directory, which needs the site's own package-lock.json. Move the site out of the workspace.",
				);
			}
			return;
		}
		if (dirname(dir) === dir) return;
	}
}

/** `name` from `<root>/amplify.jsonc` (comments and trailing commas allowed). */
function readAppName(root: string): string {
	const path = join(root, 'amplify.jsonc');
	if (!existsSync(path)) {
		throw new Error(
			`AmplifyHosting: no appName was given and ${path} does not exist. Pass appName, or add amplify.jsonc with a "name".`,
		);
	}
	const text = stripComments(readFileSync(path, 'utf-8')).replace(/,(\s*[}\]])/g, '$1');
	const name = (JSON.parse(text) as { name?: unknown }).name;
	if (typeof name !== 'string' || !name) throw new Error(`AmplifyHosting: ${path} has no "name". Pass appName, or set "name".`);
	return name;
}

/** Remove `//` and `/* *\/` comments, keeping string literals. */
function stripComments(text: string): string {
	return text.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str) => str ?? '');
}

function sortKeys(o: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.keys(o)
			.sort()
			.map((k) => [k, o[k]]),
	);
}
