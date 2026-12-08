// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AmplifyHosting`: host the site on AWS Amplify, deployed by the CDK Blocks
 * stack. A sibling of {@link Hosting}, used in its place in `index.cdk.ts`:
 *
 * ```ts
 * new AmplifyHosting(blocksStack, 'Hosting', { root: join(__dirname, '..'), api: blocksStack });
 * ```
 *
 * One `cdk deploy` then:
 *   1. creates or updates the Amplify app (`AWS::AmplifyGen3::App`), its
 *      production and preview environments, an IAM role for each, and the
 *      site's variables (`BLOCKS_API_URL` from the API's URL);
 *   2. deploys the site to the environment, after the backend: the source is
 *      uploaded and Amplify builds it with its own framework adapter
 *      (`SOURCE_CODE`), as `aws amplifygen3 deploy` would;
 *   3. sets the API's trusted origin and allowed origin to the environment's
 *      URL, read from Amplify once the deployment is live, so a new app works
 *      after its first deploy.
 *
 * Why a sibling and not a front door on `Hosting`: every `Hosting` front door
 * routes to the assets bucket and server compute `Hosting` creates, and
 * `Hosting` always creates them. Amplify brings its own CDN and compute, so a
 * door would leave those deployed and unused. This construct shares the props
 * that make sense on Amplify (`root`, `api`) so the swap stays one line.
 *
 * One stack per environment, as with `Hosting`: the production stack owns the
 * app (production and preview are declared inside it), a preview stack only
 * sets preview's variables and deploys its site, and a custom environment's
 * stack owns that `AWS::AmplifyGen3::Environment`. See `environment`.
 *
 * FileBuckets in the stack get the site's origin in their CORS rules
 * (GET, PUT and HEAD, for presigned URLs), next to their own `corsRules`.
 *
 * Deployments made outside the stack (a rollback in Amplify, the CLI, a Git
 * push, the console) are detected before each site deploy: see
 * `onExternalDeployment`.
 *
 * Built on `CfnResource` because aws-cdk-lib has no L1 for
 * `AWS::AmplifyGen3::*` yet, and on `@aws-sdk/client-amplifygen3` for the
 * deployment, which CloudFormation does not model.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AmplifyBucketCors, AmplifySiteDeploy, type OnExternalDeployment } from '@aws-cdk-blocks/hosting/constructs';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { registerSharedConfig } from './cdk/config-registry.js';
import { isBlocksBackendRoot } from './cdk/root-registry.js';
import type { BlocksStackApi } from './hosting.js';

/** The two environments every Amplify app has, declared inside the app. */
export type AmplifyPrescribedEnvironment = 'production' | 'preview';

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
	 *   stack only sets preview's variables and deploys preview's site.
	 * - any other name: a custom environment (`AWS::AmplifyGen3::Environment`)
	 *   that this stack owns, in the app the production stack owns.
	 * @default 'production'
	 */
	readonly environment?: AmplifyPrescribedEnvironment | (string & {});
	/**
	 * The Amplify app already exists, created outside the stack (for example
	 * with `aws amplifygen3 create`). The stack then declares nothing on the
	 * app: it sets only this environment's variables, through the Amplify API,
	 * and deploys its site, as a preview stack does. The first deploy replaces
	 * the site that is live; after that, the rules in `onExternalDeployment`
	 * apply. The environment keeps the role it has, so grants to `role` add
	 * nothing: change that role in IAM. Git triggers, the permission mode and
	 * the other environments are left as they are, and removing the stack
	 * removes only the variables it set.
	 * @default false
	 */
	readonly existingApp?: boolean;
	/** More variables for that environment. Values may be tokens. They are plaintext and stored in the template: don't put secrets here. */
	readonly variables?: Record<string, string>;
	/**
	 * How much of its role the site's server code may use. `FULL` is safe here
	 * because the stack creates the role with only what you grant it.
	 * Applies to the environments this stack declares.
	 * @default 'FULL'
	 */
	readonly permissionMode?: 'FULL' | 'SCOPED';
	/**
	 * What to do when the live deployment is not the one this stack deployed
	 * last: someone rolled back in Amplify, or deployed with the CLI, a Git push
	 * or the console. `'fail'` stops the stack deploy before the site changes;
	 * `'deploy'` replaces it and records a warning.
	 * @default 'fail'
	 */
	readonly onExternalDeployment?: OnExternalDeployment;
	/**
	 * Whether Git pushes and pull requests may deploy to the environments this
	 * stack declares (production and preview on the production stack, or the
	 * custom environment). By default they can't: the stack deploys the site, and
	 * a Git deployment would make the next stack deploy stop (see
	 * `onExternalDeployment`). The stack declares each environment's Git source
	 * with no trigger events (production tracks `main`, preview every other
	 * branch, a custom environment its own name), with or without a connected
	 * repository (a connected one stays connected). If the triggers are turned
	 * back on in the CLI or console, the next site deploy warns, and the next
	 * deploy that updates the app turns them off. Set
	 * `true` to leave the environments' Git settings to the CLI and console.
	 * @default false
	 */
	readonly allowGitDeploys?: boolean;
	/**
	 * Whether the site serves the API on its own origin, by rewriting
	 * `/cdk-blocks/*` to it (as `withBlocks()` does). Then the site's URL is the
	 * API's public origin (sign-in redirects and cookies use it); otherwise the
	 * API keeps its own, and the site's URL is only an allowed CORS origin.
	 * @default detected: true when the site's `next.config.*` calls `withBlocks(` or has a `'/cdk-blocks/...'` path
	 */
	readonly sameOriginApi?: boolean;
	/** Extra paths left out of the source upload (`node_modules`, `.next`, `cdk.out` and others always are). */
	readonly exclude?: string[];
	/**
	 * What happens to the Amplify app (or the custom environment), and the
	 * environments' roles, when it leaves the stack. A kept app keeps serving its
	 * site; delete it with `aws amplifygen3 app delete` when it is no longer needed.
	 * @default RemovalPolicy.RETAIN
	 */
	readonly removalPolicy?: cdk.RemovalPolicy;
}

export class AmplifyHosting extends Construct implements iam.IGrantable {
	/** The environment's URL, e.g. `https://my-app.amplify.app` (known after the deploy). */
	readonly url: string;
	/** The Amplify app's ARN. */
	readonly appArn: string;
	readonly appName: string;
	/** The environment this stack deploys to. */
	readonly environmentName: string;
	/**
	 * The deployed environment's IAM role. Grant to it to give the site's server
	 * code AWS access. On a preview stack it is the role the production stack
	 * created for preview, looked up by name. With `existingApp`, the role the
	 * environment already has, which the stack doesn't change (grants add nothing).
	 */
	readonly role!: iam.IRole;
	readonly grantPrincipal: iam.IPrincipal;
	/** The site deployment, for ordering and for its `deploymentId` / `warning`. */
	readonly siteDeploy: AmplifySiteDeploy;
	private readonly variables: Record<string, string>;

	constructor(scope: Construct, id: string, props: AmplifyHostingProps) {
		super(scope, id);
		const stack = cdk.Stack.of(this);
		const appName = props.appName ?? readAppName(props.root);
		const environment = props.environment ?? 'production';
		this.appName = appName;
		this.environmentName = environment;
		const permissionMode = props.permissionMode ?? 'FULL';
		if (props.allowGitDeploys && (props.onExternalDeployment ?? 'fail') === 'fail') {
			cdk.Annotations.of(this).addWarningV2(
				'@aws-cdk-blocks/core:AmplifyGitDeploysStopStackDeploys',
				"allowGitDeploys is true and onExternalDeployment is 'fail': every Git deploy makes the next stack deploy stop. Set onExternalDeployment: 'deploy' to let the stack's version win.",
			);
		}
		// Git pushes and pull requests deploy outside the stack. Unless allowed,
		// the stack declares each environment's Git source with no triggers, which
		// works whether or not a repository is connected.
		const noGitDeploys = (branches: string[]) =>
			props.allowGitDeploys
				? undefined
				: { GitSource: { BranchMatchPatterns: branches, DeploymentTriggerEvents: [] } };

		const apiUrl = props.api ? (props.api.publicApiUrl ?? props.api.apiUrl) : undefined;
		this.variables = {
			...(apiUrl ? { BLOCKS_API_URL: apiUrl } : {}),
			BLOCKS_PLATFORM_ENV: environment,
			...props.variables,
		};
		const declaredVariables = cdk.Lazy.any({
			produce: () =>
				Object.entries(this.variables).map(([Key, Value]) => ({
					Key,
					Value,
					Type: 'PLAINTEXT',
					Scope: 'ALL',
				})),
		});

		// Who owns what, with one stack per environment:
		// (That CloudFormation leaves variables it doesn't declare alone, including
		// on an inline environment that declares none, was verified live.)
		// - the production stack owns the app, production and preview (inline),
		//   and both roles. It declares only production's variables, so preview's
		//   are left to the preview stack (CloudFormation leaves undeclared ones be);
		// - the preview stack declares nothing on the app and sets preview's
		//   variables itself, through the site deploy;
		// - a custom environment's stack owns that environment and its role.
		// - with existingApp, the stack declares nothing on the app and sets this
		//   environment's variables itself, as the preview stack does.
		const existingApp = props.existingApp ?? false;
		let owner: cdk.CfnResource | undefined;
		let roleFromEnvironment = false;
		if (existingApp) {
			this.appArn = appArnOf(stack, appName);
			roleFromEnvironment = true;
		} else if (environment === 'production') {
			const roles = {
				production: this.environmentRole('production', appName),
				preview: this.environmentRole('preview', appName, previewRoleName(appName, stack.region)),
			};
			this.role = roles.production;
			const app = new cdk.CfnResource(this, 'App', {
				type: 'AWS::AmplifyGen3::App',
				properties: {
					AppName: appName,
					ProductionEnvironment: {
						EnvironmentRoleArn: roles.production.roleArn,
						EnvironmentRolePermissionMode: permissionMode,
						EnvironmentVariables: declaredVariables,
						SourceConfig: noGitDeploys(['main']),
					},
					PreviewEnvironment: {
						EnvironmentRoleArn: roles.preview.roleArn,
						EnvironmentRolePermissionMode: permissionMode,
						SourceConfig: noGitDeploys(['*', '!main']),
					},
				},
			});
			const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
			app.applyRemovalPolicy(removalPolicy);
			for (const r of Object.values(roles)) {
				// The roles and their policies must exist before Amplify assumes them.
				app.node.addDependency(r);
				// A kept app keeps its roles: without them its environments can't build or run.
				r.applyRemovalPolicy(removalPolicy);
			}
			this.appArn = app.getAtt('AppArn').toString();
			owner = app;
		} else if (environment === 'preview') {
			this.role = iam.Role.fromRoleName(this, 'previewRole', previewRoleName(appName, stack.region));
			this.appArn = appArnOf(stack, appName);
		} else {
			const role = this.environmentRole(environment, appName);
			this.role = role;
			const env = new cdk.CfnResource(this, 'Environment', {
				type: 'AWS::AmplifyGen3::Environment',
				properties: {
					AppName: appName,
					EnvironmentName: environment,
					EnvironmentRoleArn: role.roleArn,
					EnvironmentRolePermissionMode: permissionMode,
					EnvironmentVariables: declaredVariables,
					SourceConfig: noGitDeploys([environment]),
				},
			});
			env.applyRemovalPolicy(props.removalPolicy ?? cdk.RemovalPolicy.RETAIN);
			env.node.addDependency(role);
			role.applyRemovalPolicy(props.removalPolicy ?? cdk.RemovalPolicy.RETAIN);
			this.appArn = appArnOf(stack, appName);
			owner = env;
		}

		this.siteDeploy = new AmplifySiteDeploy(this, 'Site', {
			appName,
			appArn: this.appArn,
			environmentName: environment,
			sourceDir: props.root,
			exclude: props.exclude,
			variables: () => this.variables,
			onExternalDeployment: props.onExternalDeployment,
			allowGitDeploys: props.allowGitDeploys,
			// Preview is declared in the production stack's app, and an existing app
			// in no stack, so these set their variables through the Amplify API, on
			// their own environment only.
			manageVariables: existingApp || environment === 'preview',
			existingApp,
		});
		if (roleFromEnvironment) {
			// The role the app was created with, read from Amplify by the site deploy.
			this.role = iam.Role.fromRoleArn(this, 'Role', this.siteDeploy.roleArn, { mutable: false });
		}
		this.grantPrincipal = this.role;
		// After the app or environment (and so after the API whose URL its variables carry).
		if (owner) this.siteDeploy.node.addDependency(owner);
		this.url = this.siteDeploy.url;

		if (props.api) {
			// The site's URL exists only once Amplify has deployed it, and the
			// custom resource reads it then, so the API trusts the site from the
			// first deploy. (The config upload waits for the site deploy.) Each
			// environment's stack registers only its own environment's URL.
			const configOwner = isBlocksBackendRoot(props.api) ? props.api : this;
			if (props.sameOriginApi ?? rewritesApi(props.root)) {
				props.api.publishPublicOrigin?.();
				registerSharedConfig(configOwner, 'BLOCKS_PUBLIC_ORIGIN', this.url);
			}
			registerSharedConfig(configOwner, 'CORS_HOSTING_ORIGINS', this.url);
		}

		// FileBuckets get the site's origins in their CORS rules once its URL is
		// known, so the site can use presigned URLs. A custom resource after the
		// site deploy adds them: declaring the URL on the bucket would be a
		// dependency cycle (bucket -> site -> API -> handler policy -> bucket).
		// Collected at synth, so FileBuckets declared after this construct count too.
		const site = this.siteDeploy;
		const url = this.url;
		let added = false;
		cdk.Aspects.of(this).add({
			visit: (node) => {
				if (node !== this || added) return;
				added = true;
				const buckets = fileBuckets(stack);
				if (!buckets.length) return;
				const cors = new AmplifyBucketCors(this, 'BucketCors', { buckets, url, environmentName: environment });
				cors.node.addDependency(site);
			},
		});

		// `HostingUrl`, as `Hosting` names it, so the deploy and sandbox scripts print the site's URL.
		new cdk.CfnOutput(this, 'HostingUrl', { value: this.url });
		new cdk.CfnOutput(this, 'AmplifyDeploymentId', { value: this.siteDeploy.deploymentId });
		new cdk.CfnOutput(this, 'AmplifySiteDeployWarning', {
			value: cdk.Fn.join('', ['-', this.siteDeploy.warning]),
		});
	}

	/** Add a variable to the deployed environment. A change redeploys the site. */
	addVariable(key: string, value: string): void {
		this.variables[key] = value;
	}

	/** The IAM role an environment runs as: Amplify's trust policy, plus its log groups. */
	private environmentRole(env: string, appName: string, roleName?: string): iam.Role {
		const stack = cdk.Stack.of(this);
		const role = new iam.Role(this, `${env}Role`, {
			roleName,
			assumedBy: new iam.ServicePrincipal('amplifygen3.amazonaws.com', {
				conditions: {
					StringEquals: { 'aws:SourceAccount': stack.account },
					ArnEquals: {
						'aws:SourceArn': `arn:${stack.partition}:amplifygen3:${stack.region}:${stack.account}:app/${appName}/environment/${env}`,
					},
				},
			}),
		});
		// Without these, builds succeed but Amplify never creates the build's log group.
		role.addToPolicy(
			new iam.PolicyStatement({
				actions: [
					'logs:CreateLogGroup',
					'logs:CreateLogStream',
					'logs:PutLogEvents',
					'logs:DescribeLogStreams',
					'logs:PutRetentionPolicy',
				],
				resources: [
					`arn:${stack.partition}:logs:${stack.region}:${stack.account}:log-group:/aws/amplifygen3/${appName}/*`,
				],
			}),
		);
		return role;
	}
}

/**
 * The preview role's name. The production stack creates it and the preview
 * stack looks it up, so the preview stack can grant to it. Includes the Region
 * because role names are account-wide. Being named, the role can't be replaced
 * in place: a change that needs a new role fails until the old one is gone.
 */
export function previewRoleName(appName: string, region: string): string {
	if (cdk.Token.isUnresolved(region)) {
		throw new Error('AmplifyHosting: the stack needs an explicit env.region, which names the preview role.');
	}
	const name = `${appName}-preview-${region}`;
	if (name.length > 64) {
		throw new Error(
			`AmplifyHosting: the preview role name ${name} is over IAM's 64 characters; use an appName of at most ${64 - name.length + appName.length}.`,
		);
	}
	return name;
}

function appArnOf(stack: cdk.Stack, appName: string): string {
	return `arn:${stack.partition}:amplifygen3:${stack.region}:${stack.account}:app/${appName}`;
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

/** Whether the site's Next.js config rewrites `/cdk-blocks/*` to the API (directly or through `withBlocks()`). */
function rewritesApi(root: string): boolean {
	for (const f of ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts', 'next.config.mts']) {
		const path = join(root, f);
		// A call or a path, not a mention in a comment.
		if (existsSync(path) && /withBlocks\s*\(|['"`]\/cdk-blocks\//.test(readFileSync(path, 'utf-8'))) return true;
	}
	return false;
}

/** `name` from `<root>/amplify.jsonc` (comments and trailing commas allowed). */
function readAppName(root: string): string {
	const path = join(root, 'amplify.jsonc');
	if (!existsSync(path)) {
		throw new Error(
			`AmplifyHosting: no appName was given and ${path} does not exist. Pass appName, or add amplify.jsonc with a "name".`,
		);
	}
	const text = readFileSync(path, 'utf-8')
		.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str) => str ?? '')
		.replace(/,(\s*[}\]])/g, '$1');
	const name = (JSON.parse(text) as { name?: unknown }).name;
	if (typeof name !== 'string' || !name)
		throw new Error(`AmplifyHosting: ${path} has no "name". Pass appName, or set "name".`);
	return name;
}
