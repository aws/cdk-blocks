// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { AwsCredentialIdentity } from '@smithy/types';
import { profileArg } from './credential-guidance.js';
import { REGION_CODE } from './deployment-target.js';

/**
 * Pre-deploy CDK bootstrap check. For internal use only.
 *
 * CDK deploys through resources that `cdk bootstrap` creates once per account and
 * Region. In an account and Region that were never bootstrapped, `cdk deploy`
 * fails only after synthesis and the asset builds, with
 * `SSM parameter /cdk-bootstrap/<qualifier>/version not found`. Reading that
 * parameter before the deploy turns it into an immediate message with the command
 * that bootstraps this account and Region.
 *
 * Only a missing parameter stops the deploy. Any other result, such as a denied
 * read, a network error or a timeout, is inconclusive and the deploy continues:
 * CDK reads the parameter with its bootstrap roles, so credentials that cannot
 * read it may still deploy.
 *
 * The check never bootstraps. Bootstrapping creates IAM roles and other resources
 * in the account, which is the user's decision.
 */

/** The qualifier of the default stack synthesizer (`DefaultStackSynthesizer.DEFAULT_QUALIFIER` in aws-cdk-lib). */
const DEFAULT_BOOTSTRAP_QUALIFIER = 'hnb659fds';

/** The qualifiers that the bootstrap template accepts. */
const QUALIFIER = /^[A-Za-z0-9_-]{1,10}$/;

/** The name `cdk bootstrap` gives the bootstrap stack unless `toolkitStackName` in `cdk.json` sets another. */
const DEFAULT_TOOLKIT_STACK_NAME = 'CDKToolkit';

/** The stack names that CloudFormation accepts. */
const STACK_NAME = /^[A-Za-z][A-Za-z0-9-]{0,127}$/;

const ACCOUNT_ID = /^\d{12}$/;

const BOOTSTRAP_DOCS_URL = 'https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html';

/** Where to read the bootstrap version parameter, with the credentials that the credential check verified. */
export interface BootstrapTarget {
	region: string;
	/** The profile passed to the SDK client, if any. */
	profile?: string;
	credentials: AwsCredentialIdentity;
}

/**
 * Read the SSM parameter `name` in the target Region. Rejects with the SDK error,
 * whose `name` is `ParameterNotFound` when the parameter does not exist.
 * Injectable so tests send no requests.
 */
export type BootstrapVersionReader = (target: BootstrapTarget, name: string) => Promise<unknown>;

/** Default reader: SSM GetParameter, with one attempt and short timeouts. */
const sdkBootstrapVersionReader: BootstrapVersionReader = async ({ region, profile, credentials }, Name) => {
	// Loaded on demand, like the STS client, so that the dev server and mock tests never load it.
	const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm');
	const client = new SSMClient({
		region,
		profile,
		credentials,
		maxAttempts: 1,
		// Without throwOnRequestTimeout the handler only logs a warning when the request times out.
		requestHandler: { connectionTimeout: 1000, requestTimeout: 2000, throwOnRequestTimeout: true },
	});
	try {
		return await client.send(new GetParameterCommand({ Name }));
	} finally {
		client.destroy();
	}
};

/** Input for {@link cdkBootstrapFailure}. */
export interface CdkBootstrapCheckOptions extends BootstrapTarget {
	/** How the user runs the deploy, used in the message (for example `npm run deploy -- --profile dev`). */
	invocation: string;
	/** The account ID from STS GetCallerIdentity. */
	account: string;
	/** The `@aws-cdk/core:bootstrapQualifier` context value; the default qualifier when unset. */
	qualifier?: string;
	/** The `toolkitStackName` setting of `cdk.json`: the name of the bootstrap stack. `CDKToolkit` when unset. */
	toolkitStackName?: string;
	/**
	 * Print the command with `--express`, with a line on recovering from a failed
	 * bootstrap. The sandbox commands turn it on, as they deploy in CloudFormation
	 * Express mode themselves; production deploys never use Express mode. Default `false`.
	 */
	express?: boolean;
	read?: BootstrapVersionReader;
}

/**
 * Check that CDK has been bootstrapped in the account and Region. Resolves to the
 * message for the user when the bootstrap version parameter does not exist, and to
 * `undefined` when it exists or the check is inconclusive. Never rejects.
 *
 * The printed command passes `--app=` so that `cdk bootstrap` does not synthesize
 * the app in `cdk.json` to find environments: the command names the environment.
 * It passes the profile the deploy used too, so that it runs in the same account
 * from a shell that does not export it. Run in the project directory, CDK still
 * reads the bootstrap qualifier from `cdk.json`.
 *
 * With `express` (the sandbox commands), it also passes `--express`, which creates
 * the `CDKToolkit` stack in CloudFormation Express mode: CloudFormation reports each
 * resource complete without waiting for it to stabilize, so the create finishes
 * sooner. CDK CLI versions before 2.1129.0 ignore the flag and bootstrap as usual.
 * `cdk bootstrap` has no rollback option, so an Express bootstrap runs with
 * automatic rollback off: a failed create stays in `CREATE_FAILED` with the
 * resources it made, which `cdk bootstrap` does not delete before trying again,
 * and the version parameter this check reads can be among them. So the message
 * says to delete the failed stack before running the command again. It names the
 * stack that `cdk bootstrap` creates, which `toolkitStackName` in `cdk.json` sets:
 * in a shared account, `CDKToolkit` can be the healthy bootstrap stack of another app.
 * It names the account and Region instead of printing a `delete-stack` command:
 * the sandbox can deploy with access keys from `.env.local`, which the user's shell
 * does not have, so a pasted command could delete a stack of that name in another account.
 */
export async function cdkBootstrapFailure({
	invocation,
	account,
	region,
	profile,
	credentials,
	qualifier = DEFAULT_BOOTSTRAP_QUALIFIER,
	toolkitStackName = DEFAULT_TOOLKIT_STACK_NAME,
	express = false,
	read = sdkBootstrapVersionReader,
}: CdkBootstrapCheckOptions): Promise<string | undefined> {
	// CDK rejects a qualifier that the template does not accept; leave that error to CDK.
	if (!QUALIFIER.test(qualifier)) return undefined;
	const parameterName = `/cdk-bootstrap/${qualifier}/version`;
	try {
		await read({ region, profile, credentials }, parameterName);
		return undefined;
	} catch (error) {
		if (!(error instanceof Error) || error.name !== 'ParameterNotFound') return undefined;
	}
	const accountArg = ACCOUNT_ID.test(account) ? account : '<account-id>';
	const regionArg = REGION_CODE.test(region) ? region : '<region>';
	// A name CloudFormation accepts; any other value prints as a placeholder.
	const stackArg = STACK_NAME.test(toolkitStackName) ? toolkitStackName : '<stack-name>';
	return [
		`CDK is not bootstrapped in Region ${regionArg} of account ${accountArg}, so \`${invocation}\` cannot deploy there ` +
			`(SSM parameter ${parameterName} not found).`,
		'  Bootstrap once per account and Region. From this project directory, run:',
		`    npx cdk bootstrap aws://${accountArg}/${regionArg} --app=${profile ? ` --profile ${profileArg(profile)}` : ''}${express ? ' --express' : ''}`,
		`  This creates the ${stackArg} CloudFormation stack: the S3 bucket, ECR repository and IAM roles that CDK deploys with.`,
		...(express
			? [
					`  --express creates it faster, with CloudFormation rollback off. If it fails while creating ${stackArg}, delete that`,
					`  failed stack (status CREATE_FAILED) in account ${accountArg}, Region ${regionArg}, before you run it again.`,
				]
			: []),
		...(qualifier === DEFAULT_BOOTSTRAP_QUALIFIER
			? [
					'  If the app sets a custom bootstrap qualifier in code, set the same value as',
					'  "@aws-cdk/core:bootstrapQualifier" in the cdk.json context, so that this check reads it.',
				]
			: []),
		`  See ${BOOTSTRAP_DOCS_URL}`,
		`Then re-run \`${invocation}\`.`,
	].join('\n');
}

/** A stack of a synthesized app, as far as the bootstrap check reads it. */
export interface BootstrapStackEnvironment {
	/** The Region of the stack; unset for an environment-agnostic stack, which CDK deploys to the checked Region. */
	region?: string;
	/** The account of the stack; unset for an environment-agnostic stack. */
	account?: string;
}

/**
 * Check that CDK has been bootstrapped in every Region that the stacks of a synthesized
 * app deploy to, other than the one that `checked` already passed in. An app can deploy
 * to more than the configured Region: `Hosting` puts the CloudFront alarm of an app
 * outside `us-east-1` into a second stack in `us-east-1`. CDK deploys the stacks one by
 * one, so without this check a missing bootstrap there fails the deploy only after the
 * app stack has deployed.
 *
 * Runs {@link cdkBootstrapFailure} once per Region, with the credentials, profile and
 * qualifier of `checked`. A stack in another account is skipped: these credentials read
 * only their own account, and CDK deploys there with the bootstrap roles. Resolves to the
 * messages for the Regions without a bootstrap, and to `undefined` when there is none.
 * Never rejects.
 */
export async function assemblyBootstrapFailure(
	checked: CdkBootstrapCheckOptions,
	stacks: readonly BootstrapStackEnvironment[],
): Promise<string | undefined> {
	const regions = new Set<string>();
	for (const stack of stacks) {
		if (stack.account && stack.account !== checked.account) continue;
		regions.add(stack.region ?? checked.region);
	}
	regions.delete(checked.region);
	const failures = await Promise.all([...regions].map((region) => cdkBootstrapFailure({ ...checked, region })));
	return failures.filter((failure) => failure !== undefined).join('\n\n') || undefined;
}
