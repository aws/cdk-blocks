// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What `AmplifyHosting` records in the stack for the site deploy step
 * (`scripts/amplify-site.ts`), which runs after `cdk deploy`. Shared by both
 * sides, and free of aws-cdk-lib imports so the deploy step can load it.
 */

/** The id of the `CfnOutput` holding the site's settings (CDK suffixes it with a hash). */
export const SITE_OUTPUT_ID = 'AmplifySite';

/** The construct metadata type the deploy reads from the cloud assembly before `cdk deploy`. */
export const SITE_METADATA_TYPE = 'cdk-blocks:amplify-site';

/** The settings of one site, as the `AmplifySite` output carries them (resolved by CloudFormation). */
export interface AmplifySiteSpec {
	/** The format of this record. */
	readonly v: 1;
	/** The stack's account, when the stack pins one (`env.account`). The site step refuses to run with credentials for another one, or unverified ones. */
	readonly account?: string;
	readonly region: string;
	readonly app: string;
	readonly environment: string;
	/** The site's directory, relative to the project root (`cdk deploy`'s working directory). */
	readonly root: string;
	/** Extra upload excludes, in gitignore syntax. */
	readonly exclude: string[];
	readonly onExternalDeployment: 'fail' | 'deploy';
	readonly allowGitDeploys: boolean;
	readonly existingApp: boolean;
	/** The stack keeps its app or custom environment when it is destroyed (a removal policy other than DESTROY). */
	readonly kept?: boolean;
	/** The step sets the environment's variables itself (preview and an existing app's environment, which the stack doesn't declare). */
	readonly manageVariables: boolean;
	/** The environment's variables, as the stack declares them. Part of the deploy key. */
	readonly variables: Record<string, string>;
	/** The CDK context key holding the environment's URL, custom domains and role. */
	readonly contextKey: string;
	/** The environment's URL the stack was synthesized with, or empty when it wasn't known yet. */
	readonly url: string;
	/** The custom domains routed to the environment that the stack was synthesized with, as origins. */
	readonly domains?: string[];
}

/** The construct metadata: enough to look the environment up before synth is repeated. */
export interface AmplifySiteMetadata {
	/** The stack's account, when the stack names one, or the CDK CLI resolved it from the credentials. */
	readonly account?: string;
	/** The stack pins `account` (`env.account`): the deploy refuses credentials for another account, or unverified ones. */
	readonly accountPinned?: boolean;
	readonly region: string;
	readonly app: string;
	readonly environment: string;
	readonly contextKey: string;
	/** The environment must exist before the stack deploys (preview, or an existing app): the lookup refuses early when it doesn't. */
	readonly mustExist: boolean;
	/** With `existingApp`. */
	readonly existingApp: boolean;
	/** The stack keeps its app or custom environment when it is destroyed (a removal policy other than DESTROY). */
	readonly kept?: boolean;
}

/** The value of the context key: what the deploy step learned about the environment. */
export interface AmplifySiteContext {
	readonly url?: string;
	readonly roleArn?: string;
	/** The custom domains routed to the environment, as origins (`https://www.example.com`). */
	readonly domains?: string[];
}

/**
 * The CDK context key of one environment (`cdk.context.json`). It names the
 * account, so a committed file never makes one account trust another's site.
 */
export function siteContextKey(account: string, region: string, app: string, environment: string): string {
	return `cdk-blocks:amplify:${account}:${region}:${app}:${environment}`;
}

/** An origin a site's URL or custom domain may be: `https://` and a host, nothing else. */
export const SITE_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i;

/**
 * Build output, dependencies and local state never uploaded with the site
 * source (gitignore syntax: a pattern without a slash matches at any depth).
 */
export const DEFAULT_SOURCE_EXCLUDES: readonly string[] = Object.freeze([
	'node_modules',
	'.git',
	'.next',
	'.open-next',
	'.amplify',
	'cdk.out',
	// Rewritten by the deploy (the environment's URL and role); the site doesn't read it.
	'cdk.context.json',
	'.cdk-blocks',
	'.cdk-blocks-sandbox',
	'.hosting',
	'.bb-data',
	'*.log',
]);

/**
 * Credentials and key material, never uploaded. Applied after every other
 * exclude, so a `!pattern` in `exclude` can't bring one back. Matches the
 * secret entries create-blocks-app puts in `.gitignore`, plus common local key
 * and token files. The project's own `.gitignore` is not used: it also lists
 * generated files the site build needs (the generated client).
 */
export const SECRET_SOURCE_EXCLUDES: readonly string[] = Object.freeze([
	'.env*',
	'.dev.vars*',
	'.secrets',
	'.aws',
	'credentials',
	'credentials.json',
	'.npmrc',
	'.netrc',
	'.git-credentials',
	'.pgpass',
	'*.pem',
	'*.key',
	'*.p8',
	'*.p12',
	'*.pfx',
	'*.jks',
	'*.keystore',
	'*.ppk',
	'*.gpg',
	'*.asc',
	'*.kdbx',
	'id_rsa*',
	'id_dsa*',
	'id_ecdsa*',
	'id_ed25519*',
	'*service-account*.json',
	// Terraform state and plans often hold secrets in plaintext.
	'*.tfstate',
	'*.tfstate.*',
	'*.tfvars',
	'.terraform',
]);
