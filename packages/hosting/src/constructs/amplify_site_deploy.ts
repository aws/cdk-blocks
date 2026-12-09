// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Deploys a site to an AWS Amplify environment during `cdk deploy`.
 *
 * The site source is zipped as a CDK file asset and handed to a custom
 * resource, which uploads it to Amplify and starts a deployment with
 * `SourceType: SOURCE_CODE`, so Amplify builds it with its own framework
 * adapter. The provider framework polls the deployment (`isComplete`), so a
 * build may run past Lambda's 15 minutes. See amplify_site_deploy_handler.ts
 * for the ownership rules: the marker on each deployment, the check against
 * deployments made outside the stack, promotion on rollback, and a no-op
 * Delete.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CustomResource, Duration, IgnoreMode, Lazy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { Provider } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import type { OnExternalDeployment } from './amplify_site_deploy_handler.js';
import { DEFAULT_NODE_RUNTIME } from './node_runtime.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Pre-bundled by scripts/bundle-handlers.mjs, with the Amplify SDK inlined. Dotless basename (see kv_keys.ts). */
const HANDLER_BUNDLE = join(__dirname, 'amplify_site_deploy_bundle.mjs');

/**
 * Build output, dependencies and local state never uploaded with the site
 * source (gitignore syntax: a pattern without a slash matches at any depth).
 * `.cdk-blocks/` also holds files `npm run deploy` rewrites on every run
 * (deploy history), which would otherwise change the source hash each time.
 */
export const DEFAULT_SOURCE_EXCLUDES = [
  'node_modules',
  '.git',
  '.next',
  '.open-next',
  '.amplify',
  'cdk.out',
  '.cdk-blocks',
  '.cdk-blocks-sandbox',
  '.hosting',
  '.bb-data',
  '*.log',
];

/**
 * Credentials and key material, never uploaded. Applied after every other
 * exclude, so a `!pattern` in `exclude` can't bring one back. Matches the
 * secret entries create-blocks-app puts in `.gitignore`, plus local key and
 * token files. The project's own `.gitignore` is not used: it also lists
 * generated files the site build needs (the generated client).
 */
export const SECRET_SOURCE_EXCLUDES = [
  '.env*',
  '.dev.vars',
  '.secrets',
  '.aws',
  'credentials',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ecdsa*',
  'id_ed25519*',
  '*.jks',
  '*.keystore',
  '.pgpass',
  '*service-account*.json',
  // Terraform state and plans often hold secrets in plaintext.
  '*.tfstate',
  '*.tfstate.*',
  '*.tfvars',
  '.terraform',
  'credentials.json',
];

export type AmplifySiteDeployProps = {
  /** The Amplify app to deploy to. */
  readonly appName: string;
  /** The app's ARN (for the handler's IAM policy). */
  readonly appArn: string;
  /** The environment to deploy to. */
  readonly environmentName: string;
  /** The site's source directory: what `aws amplifygen3 deploy` would upload (with `amplify.jsonc`). */
  readonly sourceDir: string;
  /** Extra paths to leave out of the upload, in gitignore syntax. Credentials are always left out. */
  readonly exclude?: string[];
  /**
   * The environment's variables, as declared on the app. Passed to the custom
   * resource so a change to any of them redeploys the site (Amplify bakes
   * variables into the build). A function is read at synth, so variables
   * added after this construct is created are included.
   */
  readonly variables?: Record<string, string> | (() => Record<string, string>);
  /**
   * What to do when the live deployment was not made by this stack's last
   * deploy (a rollback, a CLI or Git deploy, a console promotion).
   * @default 'fail'
   */
  readonly onExternalDeployment?: OnExternalDeployment;
  /**
   * Set the environment's variables through the Amplify API, before each
   * deploy, instead of declaring them in the template. For an environment this
   * stack doesn't declare: preview, which lives in the production stack's app.
   * Only this environment's variables are touched.
   * @default false
   */
  readonly manageVariables?: boolean;
  /**
   * The app was created outside any stack (`AmplifyHosting`'s `existingApp`).
   * The first deploy then replaces the site that is live instead of refusing
   * it, and a missing environment's error says to create the app.
   * @default false
   */
  readonly existingApp?: boolean;
  /**
   * Whether Git pushes may deploy to the environment. When false, a deploy that
   * finds Git triggers on (turned back on outside the stack) records a warning.
   * @default false
   */
  readonly allowGitDeploys?: boolean;
  /**
   * How long one deployment may take, polling included. At most 55 minutes,
   * inside CloudFormation's one-hour wait for a custom resource.
   * @default Duration.minutes(45)
   */
  readonly timeout?: Duration;
};

export class AmplifySiteDeploy extends Construct {
  /** The custom resource, so callers can order other resources after it. */
  readonly resource: CustomResource;
  /** The environment's URL once the deployment is live, e.g. `https://my-app.amplify.app` (a token). */
  readonly url: string;
  /** The ID of the live deployment this stack made or promoted (a token). */
  readonly deploymentId: string;
  /** A warning about a deployment replaced outside the stack, or empty (a token). */
  readonly warning: string;
  /** The environment's IAM role, as Amplify reports it (a token). */
  readonly roleArn: string;

  constructor(scope: Construct, id: string, props: AmplifySiteDeployProps) {
    super(scope, id);
    const stack = Stack.of(this);

    const timeout = props.timeout ?? Duration.minutes(45);
    if (!timeout.isUnresolved() && timeout.toMinutes() > 55) {
      throw new Error(`AmplifySiteDeploy: timeout is ${timeout.toMinutes()} minutes; at most 55 fit in CloudFormation's one-hour custom resource wait.`);
    }

    const source = new Asset(this, 'Source', {
      path: props.sourceDir,
      ignoreMode: IgnoreMode.GIT,
      exclude: [
        ...DEFAULT_SOURCE_EXCLUDES,
        ...(props.exclude ?? []),
        ...SECRET_SOURCE_EXCLUDES,
        // App code in a directory named `credentials` ships (only a `credentials` file is a secret),
        // and the user's own excludes apply after that, so they can still drop it.
        '!credentials/',
        ...(props.exclude ?? []).filter((x) => !x.startsWith('!')),
      ],
    });

    const fn = new LambdaFunction(this, 'Fn', {
      code: Code.fromAsset(dirname(HANDLER_BUNDLE), { exclude: ['*', '!amplify_site_deploy_bundle.mjs'] }),
      handler: 'amplify_site_deploy_bundle.onEvent',
      runtime: DEFAULT_NODE_RUNTIME,
      timeout: Duration.minutes(5),
      memorySize: 1024,
    });
    const pollFn = new LambdaFunction(this, 'PollFn', {
      code: Code.fromAsset(dirname(HANDLER_BUNDLE), { exclude: ['*', '!amplify_site_deploy_bundle.mjs'] }),
      handler: 'amplify_site_deploy_bundle.isComplete',
      runtime: DEFAULT_NODE_RUNTIME,
      timeout: Duration.minutes(1),
    });

    source.grantRead(fn);
    const envArn = `${props.appArn}/environment/${props.environmentName}`;
    const deploymentsArn = `${envArn}/*`;
    const read = [
      'amplifygen3:GetDeployment',
      'amplifygen3:ListDeploymentsForEnvironment',
      'amplifygen3:ListAliases',
      'amplifygen3:GetAlias',
      'amplifygen3:GetEnvironment',
    ];
    // A source upload is an account-level resource that doesn't exist until this call creates it.
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['amplifygen3:CreateSourceUpload'], resources: ['*'] }));
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'amplifygen3:CreateDeployment',
          'amplifygen3:UpdateAliasRouting',
          ...(props.manageVariables ? ['amplifygen3:PutEnvironmentVariables', 'amplifygen3:DeleteEnvironmentVariables'] : []),
        ],
        // Writes: this environment only, never the app, so a preview stack can't write to production.
        resources: [envArn, deploymentsArn],
      }),
    );
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: read, resources: [props.appArn, envArn, deploymentsArn] }));
    // The poller reads, routes the environment to what this deploy decided, and cancels our build.
    pollFn.addToRolePolicy(new iam.PolicyStatement({ actions: read, resources: [props.appArn, envArn, deploymentsArn] }));
    pollFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['amplifygen3:UpdateAliasRouting'], resources: [envArn, deploymentsArn] }));
    // Cancelling a build is deleting it: deployments only.
    for (const f of [fn, pollFn]) {
      f.addToRolePolicy(new iam.PolicyStatement({ actions: ['amplifygen3:DeleteDeployment'], resources: [deploymentsArn] }));
    }
    // CreateDeployment's tags are authorized on the environment. Nothing tags the app.
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['amplifygen3:TagResource'], resources: [envArn, deploymentsArn] }));
    // To tell a CloudFormation rollback from a forward update.
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [stack.stackId] }));

    const provider = new Provider(this, 'Provider', {
      onEventHandler: fn,
      isCompleteHandler: pollFn,
      queryInterval: Duration.seconds(10),
      totalTimeout: timeout,
    });

    const variables = props.variables;
    const resolveVariables = () => sortKeys((typeof variables === 'function' ? variables() : variables) ?? {});
    this.resource = new CustomResource(this, 'Resource', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::AmplifySiteDeploy',
      // CloudFormation's own wait, a few minutes past the provider's.
      serviceTimeout: Duration.minutes(Math.min(60, (timeout.isUnresolved() ? 45 : timeout.toMinutes()) + 5)),
      properties: {
        AppName: props.appName,
        EnvironmentName: props.environmentName,
        SourceBucket: source.s3BucketName,
        SourceKey: source.s3ObjectKey,
        SourceHash: source.assetHash,
        // One string so any change to a variable is a property change (and a redeploy).
        Variables: stack.toJsonString(Lazy.any({ produce: resolveVariables })),
        StackName: stack.stackName,
        OnExternalDeployment: props.onExternalDeployment ?? 'fail',
        ...(props.manageVariables ? { ManageVariables: 'true' } : {}),
        ...(props.allowGitDeploys ? { AllowGitDeploys: 'true' } : {}),
        ...(props.existingApp ? { ExistingApp: 'true' } : {}),
      },
    });
    this.url = this.resource.getAttString('Url');
    this.deploymentId = this.resource.getAttString('DeploymentId');
    this.warning = this.resource.getAttString('Warning');
    this.roleArn = this.resource.getAttString('RoleArn');
  }
}

function sortKeys(o: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
}

