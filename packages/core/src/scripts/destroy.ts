// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { loadProductionEnv } from './ensure-secrets.js';
import { trackCommand } from '../telemetry/trackCommand.js';
import { getCdkTelemetryEnv } from './cdk-telemetry-env.js';
import { type DeploymentTargetOptions, deploymentClientCredentials, resolveDeploymentTarget } from './deployment-target.js';
import { assertAwsCredentials } from './preflight-credentials.js';
import { createCdkOutput } from './cdk-output.js';
import { migrateLegacyDeployedConfig } from './deployed-config.js';
import { migrateLegacySandboxDir } from './migrate-sandbox-dir.js';
import { BLOCKS_SANDBOX_DIR } from '../common/constants.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { contextProductionApps, deployedStackOutputs, deployedTemplateApps, deployedTemplateOwnsApp, mayOwnAmplifyApp, retryOnThrottle, templateReaders, type SiteApiFactory, siteApis } from './amplify-deploy-step.js';
import { leftoverVariables, ownedVariable, removeSiteContext, removeSiteVariables, sitesFromOutputs, sitesInAssembly } from './amplify-site.js';
import type { AmplifySiteMetadata, AmplifySiteSpec } from '../amplify/site-spec.js';
import { getAmplifyEnvironment } from './stack-id.js';
import { join, resolve } from 'node:path';
import { ignoreClosedOutput, log } from './log.js';
import { runCapture } from './run-command.js';
import { REUSE_FRONTEND_BUILD_CONTEXT } from '../common/frontend-build.js';
import {
  type AssemblyStack,
  type AssemblyStackNode,
  type DestroyRetryDeps,
  type EmptyBucketsClients,
  destroyRetryClients,
  destroyWasThrottled,
  deterministicDestroyFailure,
  emptyUndeletedBuckets,
  inVerifiedAccount,
  outOfAccountWarning,
  runDestroyWithRetries,
  snapshotStackEvents,
  topLevelStackNodes,
} from './sandbox.js';
import { acquireSynthLock } from './synth-lock.js';

export interface DestroyOptions {
  cdkAppPath: string;
  projectRoot: string;
  /**
   * The production stack the caller expects to delete, for example `<stackId>-prod`.
   * The destroy refuses when the CDK app does not define a stack with this name.
   * It deletes that stack and Hosting's CloudFront monitoring stacks for it (see
   * {@link selectProductionStacks}), and reports "nothing to delete" instead of
   * running `cdk destroy` when none of them exists in its Region: `cdk destroy`
   * treats a missing stack as a successful no-op. Without it, the app must
   * define exactly one stack, which is the one deleted.
   */
  stackName?: string;
  /** How the user runs the destroy, in the guidance. Default: `npm run destroy`. */
  invocation?: string;
}

/** The slice of a CloudFormation client that {@link stackExists} needs. */
export interface DescribeStacksClient {
  send(command: unknown): Promise<unknown>;
}

/**
 * Whether CloudFormation has a stack named `stackName`: `false` only for the
 * `ValidationError` "Stack with id … does not exist"; `undefined` when the
 * request fails otherwise (for example AccessDenied), so the caller goes on and
 * `cdk destroy` reports any real error.
 */
export async function stackExists(
  cfn: DescribeStacksClient,
  describeStacks: (stackName: string) => unknown,
  stackName: string,
): Promise<boolean | undefined> {
  try {
    await cfn.send(describeStacks(stackName));
    return true;
  } catch (error) {
    const { name, message } = error instanceof Error ? error : { name: '', message: String(error) };
    return name === 'ValidationError' && /does not exist/.test(message) ? false : undefined;
  }
}

export interface DeployedStackOptions extends DeploymentTargetOptions {
  stackName: string;
  /** The Region to look in. Default: the Region CDK deploys to. */
  region?: string;
}

/**
 * Whether CloudFormation has the stack, looked up with the credentials and Region
 * CDK deploys with (see `assertAwsCredentials` and `deploymentClientCredentials`):
 * CDK uses environment access keys before AWS_PROFILE, and SDK clients do not read
 * `cdk.json`. `false` only when the stack does not exist; `undefined` without a
 * Region, or when the lookup fails otherwise (no credentials, AccessDenied, no network).
 */
export async function deployedStackExists(options: DeployedStackOptions): Promise<boolean | undefined> {
  const target = await resolveDeploymentTarget(options);
  const region = options.region ?? target.region;
  if (!region) return undefined;
  // Loaded only when a lookup runs, like the other SDK clients of the scripts.
  const { CloudFormationClient, DescribeStacksCommand } = await import('@aws-sdk/client-cloudformation');
  const cfn = new CloudFormationClient({ region, ...deploymentClientCredentials(target, options.env), maxAttempts: 2 });
  try {
    return await stackExists(cfn, (StackName) => new DescribeStacksCommand({ StackName }), options.stackName);
  } finally {
    cfn.destroy();
  }
}

/**
 * CDK context every synth of a destroy passes: a destroy doesn't deploy the
 * frontend, so `Hosting` reuses an existing frontend build instead of running
 * `buildCommand` and the framework build (see common/frontend-build.ts).
 */
export const DESTROY_SYNTH_CONTEXT: readonly string[] = ['--context', `${REUSE_FRONTEND_BUILD_CONTEXT}=true`];

/**
 * The prefix of the directory, inside the project's {@link BLOCKS_SANDBOX_DIR},
 * where one `npm run destroy` synthesizes the app. The stacks to delete are
 * read from that assembly and `cdk destroy --app` deletes from it, so what is
 * deleted is what was checked. Each destroy makes its own directory
 * (`mkdtemp`): a second destroy of the same checkout (another profile, another
 * terminal) can't replace the assembly between the check and the delete. It is
 * inside the project so that the app resolves its modules and assets as in
 * any other synth.
 */
export const PRODUCTION_DESTROY_ASSEMBLY_PREFIX = 'destroy-';

/** The Region of Hosting's CloudFront monitoring stack: `AWS/CloudFront` metrics exist only there. */
const MONITORING_STACK_REGION = 'us-east-1';

/**
 * A stack selector the CDK CLI reads as that one id. The CLI matches selectors
 * as glob patterns, so an id with a pattern character could select other stacks.
 */
const LITERAL_SELECTOR = /^[A-Za-z0-9][A-Za-z0-9_./-]*$/;

/** What a production destroy deletes and what it leaves in place. */
export interface ProductionDestroySelection {
  /** The app stack, then its CloudFront monitoring stacks: the only stacks `cdk destroy` is given. */
  stacks: AssemblyStackNode[];
  /** The stacks the app stack depends on, directly or not. The destroy never deletes them. */
  upstream: AssemblyStackNode[];
}

/** A stack as `cdk ls` prints it: its id, followed by `(name)` when the stack name differs. */
function stackLabel(stack: AssemblyStackNode): string {
  return stack.stackName === stack.id ? stack.selector : `${stack.selector} (${stack.stackName})`;
}

/**
 * Choose the stacks a production destroy deletes, from the top-level stacks of
 * the synthesized app (see {@link topLevelStackNodes}). Throws, before anything
 * is deleted, when the choice is not safe.
 *
 * `cdk destroy` acts on the stacks the app defines, not on the name the caller
 * printed and confirmed, so the app must define `stackName`: an app whose
 * `index.cdk.ts` names its stack differently (an app created before
 * `.cdk-blocks/config.json`, or a stackId that does not match) would delete
 * another stack than the one named.
 *
 * Besides the app stack, only the stack `Hosting` adds for the CloudFront 5xx
 * alarm is deleted: one that depends on the app stack, is named
 * `<stackName>-CfMonitoring-<8 hex>` and is in us-east-1. Any other stack that
 * depends on the app stack, directly or through another stack, stops the
 * destroy: CloudFormation can't delete the app stack under it, and it is not
 * this command's to delete. The stacks the app stack depends on (a Lambda@Edge
 * `edge-lambda-stack-*`, a VPC lookup stack, a stack another app shares) are
 * returned as `upstream` and never deleted.
 *
 * @internal
 */
export function selectProductionStacks(
  nodes: AssemblyStackNode[],
  stackName: string | undefined,
  invocation = 'npm run destroy',
): ProductionDestroySelection {
  const defined = nodes.length > 0 ? nodes.map(stackLabel).join(', ') : 'no stack';
  let app: AssemblyStackNode;
  if (stackName) {
    const named = nodes.filter((node) => node.stackName === stackName);
    if (named.length === 0) {
      throw new Error(
        `The CDK app (cdk-blocks/index.cdk.ts) defines ${defined}, ` +
          `not ${stackName}, the production stack that .cdk-blocks/config.json names; nothing was deleted. ` +
          `Set "stackId" in .cdk-blocks/config.json so that <stackId>-prod is the app's production stack, ` +
          `or name the stack in index.cdk.ts with getStackName().`,
      );
    }
    if (named.length > 1) {
      throw new Error(
        `The CDK app (cdk-blocks/index.cdk.ts) defines ${named.length} stacks named ${stackName} ` +
          `(${named.map((node) => `${node.selector} in ${node.region ?? 'the default Region'}`).join(', ')}), ` +
          `and \`${invocation}\` deletes one production stack; nothing was deleted. ` +
          `Delete each of them by its id with \`cdk destroy\`.`,
      );
    }
    app = named[0];
  } else {
    if (nodes.length !== 1) {
      throw new Error(
        `The CDK app (cdk-blocks/index.cdk.ts) defines ${defined}, and the destroy was not given the ` +
          `production stack to delete; nothing was deleted. Pass \`stackName\` to destroy().`,
      );
    }
    app = nodes[0];
  }

  // Every stack that depends on the app stack, directly or through another stack.
  const dependentIds = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const node of nodes) {
      if (node.id === app.id || dependentIds.has(node.id)) continue;
      if (node.dependencies.some((id) => id === app.id || dependentIds.has(id))) {
        dependentIds.add(node.id);
        grew = true;
      }
    }
  }
  const dependents = nodes.filter((node) => dependentIds.has(node.id));
  const monitoringName = new RegExp(`^${app.stackName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-CfMonitoring-[0-9a-f]{8}$`);
  const foreign = dependents.filter(
    (node) =>
      !(node.dependencies.includes(app.id) && monitoringName.test(node.stackName) && node.region === MONITORING_STACK_REGION),
  );
  if (foreign.length > 0) {
    const names = foreign.map(stackLabel).join(', ');
    throw new Error(
      `${names} ${foreign.length === 1 ? 'depends' : 'depend'} on ${app.stackName}, and \`${invocation}\` deletes only ` +
        `${app.stackName} and the CloudFront monitoring stack that Hosting adds for it; nothing was deleted. ` +
        `Delete ${names} first, then re-run \`${invocation}\`.`,
    );
  }

  const stacks = [app, ...dependents];
  const unselectable = stacks.filter((stack) => !LITERAL_SELECTOR.test(stack.selector));
  if (unselectable.length > 0) {
    throw new Error(
      `\`${invocation}\` can't select ${unselectable.map(stackLabel).join(', ')}: the CDK CLI reads a stack id ` +
        `with a character outside letters, digits, "_", ".", "/" and "-" as a pattern, which could match another ` +
        `stack; nothing was deleted. Delete the stack in the CloudFormation console.`,
    );
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const selectedIds = new Set(stacks.map((stack) => stack.id));
  const upstreamIds = new Set<string>();
  const pending = stacks.flatMap((stack) => stack.dependencies);
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (selectedIds.has(id) || upstreamIds.has(id)) continue;
    upstreamIds.add(id);
    pending.push(...(byId.get(id)?.dependencies ?? []));
  }
  return { stacks, upstream: nodes.filter((node) => upstreamIds.has(node.id)) };
}

/**
 * Synthesize the production app once into `assemblyDir` and return its
 * top-level stacks.
 */
function synthesizeProductionStacks(options: DestroyOptions, cdkEnv: NodeJS.ProcessEnv, assemblyDir: string): AssemblyStackNode[] {
  // A synth stages the frontend in directories every command of the checkout shares (see synth-lock.ts).
  const synthLock = acquireSynthLock(options.projectRoot, options.invocation ?? 'npm run destroy');
  try {
    // runCapture (cross-platform, captures stderr): the synth's own output is not the destroy's.
    runCapture(
      'npx',
      [
        'cdk', 'synth',
        '--quiet',
        '--output', assemblyDir,
        '--context', `projectRoot=${options.projectRoot}`,
        ...DESTROY_SYNTH_CONTEXT,
      ],
      { cwd: options.projectRoot, env: cdkEnv },
    );
  } catch (e) {
    const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr ?? '') : '';
    const detail = stderr || (e instanceof Error ? e.message : String(e));
    throw new Error(`Could not synthesize the CDK app with 'cdk synth' to find its stacks, so nothing was deleted: ${detail}`);
  } finally {
    synthLock.release();
  }
  return topLevelStackNodes(assemblyDir);
}

export async function destroy(options: DestroyOptions) {
  ignoreClosedOutput();
  return trackCommand('destroy', async () => {
    migrateLegacySandboxDir(options.projectRoot);
    migrateLegacyDeployedConfig(join(options.projectRoot, BLOCKS_SANDBOX_DIR));

    // The same environment as the production deploy: `.env.production` can set
    // AWS_PROFILE and AWS_REGION (an exported variable wins), so without it the
    // destroy could target other credentials or another Region than the deploy.
    loadProductionEnv();
    log.progress(`🗑️  Destroying ${getAmplifyEnvironment() ? 'the Amplify environment' : 'production'} stack...`);
    process.env.BLOCKS_STAGE = 'production';

    // Fail fast on a missing/expired credential BEFORE entering the retry loop:
    // a credential error is deterministic, so retrying it only burns the full
    // [60s, 120s] backoff (the Telemetry E2E timeout this guards against). The
    // retry loop is for transient teardown blockers (bucket-blocked delete,
    // DeleteRestApi 429 throttle, ENI detach), never auth. A missing Region
    // stops it too: the check would otherwise be skipped, and CDK's failure
    // (`UnresolvedAccount`) retried.
    const verified = await assertAwsCredentials({
      command: 'destroy',
      invocation: options.invocation,
      projectRoot: options.projectRoot,
      accountDetails: false,
      requireRegion: true,
    });

    const cdkEnv = {
      ...process.env,
      NODE_OPTIONS: '--conditions=cdk',
      ...getCdkTelemetryEnv('production'),
    };

    // This destroy's own assembly directory (see PRODUCTION_DESTROY_ASSEMBLY_PREFIX),
    // removed whatever the outcome: a retry of a failed destroy synthesizes again.
    const sandboxDir = resolve(options.projectRoot, BLOCKS_SANDBOX_DIR);
    mkdirSync(sandboxDir, { recursive: true });
    const assemblyDir = mkdtempSync(join(sandboxDir, PRODUCTION_DESTROY_ASSEMBLY_PREFIX));
    try {
      // One synth: the stacks are chosen from this assembly, and `cdk destroy`
      // deletes from it (see productionDestroyDeps), never from a second synth.
      const selection = selectProductionStacks(
        synthesizeProductionStacks(options, cdkEnv, assemblyDir),
        options.stackName,
        options.invocation,
      );
      const target = await resolveDeploymentTarget({ projectRoot: options.projectRoot });
      const place = (stack: AssemblyStack): string => `${stack.stackName} in Region ${stack.region ?? target.region}`;
      // This destroy's own AWS calls go only to the account STS verified (see inVerifiedAccount):
      // any other stack is unknown, never "not there", and `cdk destroy` still gets it.
      const account = verified?.account;
      const skipped = [...selection.stacks, ...selection.upstream].filter((stack) => !inVerifiedAccount(stack, account));
      if (skipped.length > 0) log.warn(outOfAccountWarning(skipped, account));
      const exists = async (stack: AssemblyStackNode): Promise<boolean | undefined> =>
        inVerifiedAccount(stack, account)
          ? deployedStackExists({ projectRoot: options.projectRoot, stackName: stack.stackName, region: stack.region })
          : undefined;
      const [app, ...monitoring] = selection.stacks;

      if (options.stackName) {
        const found = await Promise.all(selection.stacks.map(exists));
        if (found.every((stackFound) => stackFound === false)) {
          console.log(`\nℹ️  There is no stack ${selection.stacks.map(place).join(', and no stack ')}; nothing to delete.`);
          return;
        }
        // A destroy that stopped after the app stack, or an app stack deleted by hand: finish it.
        const left = monitoring.filter((_, index) => found[index + 1] === true);
        if (found[0] === false && left.length > 0) {
          console.log(`\nℹ️  There is no stack ${place(app)}; deleting what is left of the app: ${left.map(place).join(', ')}.`);
        }
      }
      // The order CDK deletes in: a stack that depends on another goes first.
      log.progress(`   Deleting ${[...monitoring, app].map(place).join(', then ')}`);

      // Reuse the sandbox path's shipped teardown-retry machinery: on a failed
      // destroy, empty the stacks' versioned S3 buckets (the autoDeleteObjects
      // Lambda never provisions on a failed CREATE, so the bucket blocks the
      // delete and the stack + its IAM roles leak) and back off before retrying.
      // The backoff also rides out a transient API Gateway control-plane throttle
      // (DeleteRestApi 429), which single-shot `cdk destroy` surfaced as a hard
      // teardown failure with no recovery. A failure whose stack events show such
      // a throttle gets a longer, jittered backoff (see runDestroyWithRetries).
      // The Amplify sites: what may stop the destroy, and the variables to remove before it.
      const credentials = deploymentClientCredentials(target);
      const stackRegion = app.region ?? target.region ?? undefined;
      const removedVariables: { site: AmplifySiteSpec; keys: string[] }[] = [];
      const sites = await amplifyDestroyPreflight({
        stack: app.stackName,
        inAccount: inVerifiedAccount(app, account),
        account,
        primary: !getAmplifyEnvironment(),
        assemblySites: sitesInAssembly(assemblyDir)
          .filter((s) => s.stack === app.stackName)
          .map((s) => s.site),
        exists: () => exists(app),
        readOutputs: () => deployedStackOutputs(app.stackName, stackRegion, credentials),
        listEnvStacks: () => environmentStacks(app.stackName, stackRegion, credentials),
        mayOwnApp: () =>
          mayOwnAmplifyApp({
            projectRoot: options.projectRoot,
            cdkSource: existsSync(options.cdkAppPath) ? readFileSync(options.cdkAppPath, 'utf-8') : undefined,
          }),
        templateOwnsApp: () =>
          deployedTemplateOwnsApp(
            templateReaders({
              stack: app.stackName,
              region: stackRegion,
              credentials,
              account: app.account ?? account,
              qualifier: target.bootstrapQualifier,
            }),
          ),
        knownApps: async () => {
          const fromContext = contextProductionApps(options.projectRoot, account);
          if (fromContext.length) return fromContext;
          const names = await deployedTemplateApps(
            templateReaders({ stack: app.stackName, region: stackRegion, credentials, account: app.account ?? account, qualifier: target.bootstrapQualifier }),
          );
          return stackRegion ? (names ?? []).map((name) => ({ app: name, region: stackRegion })) : [];
        },
        removed: removedVariables,
        apis: siteApis(credentials),
        invocation: options.invocation,
        log: (line) => log.progress(line),
        warn: (line) => log.warn(line),
      });

      const clients = await destroyRetryClients(options.projectRoot);
      try {
        await runDestroyWithRetries(
          productionDestroyDeps(options, cdkEnv, { assemblyDir, stacks: selection.stacks, account }, clients),
        );
      } catch (error) {
        const note = variablesRemovedNote(removedVariables);
        if (note) console.log(note);
        throw error;
      }

      for (const site of sites) {
        console.log(siteAfterDestroy(site));
        // The app or environment went with the stack: a new one may get another URL.
        if (!site.existingApp && !site.kept) removeSiteContext(options.projectRoot, site.contextKey);
      }

      // What the app stack depended on is still there, unless it was never deployed (a lookup-only stack).
      const upstreamFound = await Promise.all(selection.upstream.map(exists));
      const remaining = selection.upstream.filter((_, index) => upstreamFound[index] !== false);
      if (remaining.length > 0) {
        console.log(
          [
            `\nℹ️  Not deleted: ${app.stackName} depended on ${remaining.length === 1 ? 'this stack' : 'these stacks'}, ` +
              `which \`${options.invocation ?? 'npm run destroy'}\` never deletes:`,
            ...remaining.map((stack) => `     ${place(stack)}`),
            '   To delete one that nothing else uses, run from the project directory:',
            ...remaining.map((stack) => `     NODE_OPTIONS="--conditions=cdk" npx cdk destroy --exclusively ${stack.selector}`),
          ].join('\n'),
        );
      }
    } finally {
      rmSync(assemblyDir, { recursive: true, force: true });
    }
  });
}

/**
 * The {@link runDestroyWithRetries} dependencies the production `destroy`
 * runs with. A separate function so a test can pin the wiring (the stack
 * selection, throttle detection, bucket emptying) without spawning cdk.
 * `clients` are the AWS clients the retry uses (see {@link destroyRetryClients}).
 *
 * `cdk destroy` gets the assembly that `stacks` were read from (`--app
 * <assemblyDir>`: no second synth) and those stacks by id, with
 * `--exclusively`: without it the CLI adds every stack that depends on a
 * selected one. Never `--all`, which would delete every stack the app defines,
 * also one it shares with another app. CDK deletes a stack that depends on
 * another selected stack first, so the us-east-1 monitoring stack goes before
 * the app stack it reads the distribution id from.
 *
 * The retry's own AWS calls are made only for the stacks in `account`, the
 * account the credential check verified (see {@link inVerifiedAccount});
 * `cdk destroy` gets every stack. Before a retry it empties only the buckets
 * that CloudFormation could not delete in the failed attempt because they
 * hold objects (see `emptyUndeletedBuckets`): a production stack retains its
 * data buckets, and the retry must never empty one of those. The attempt's
 * events are those after each stack's newest event before it.
 */
export function productionDestroyDeps(
  options: DestroyOptions,
  cdkEnv: NodeJS.ProcessEnv,
  selected: { assemblyDir: string; stacks: AssemblyStackNode[]; account: string | undefined },
  clients: Required<EmptyBucketsClients>,
): DestroyRetryDeps {
  const cdkArgs = [
    'cdk', 'destroy',
    '--app', selected.assemblyDir,
    // No build command: the CLI would run cdk.json's `build` again for an assembly (see buildCdkDeployArgs).
    '--build=',
    '--exclusively',
    ...selected.stacks.map((stack) => stack.selector),
    '--force',
  ];
  // At BLOCKS_LOG_LEVEL=quiet|normal the CDK stream is condensed and retained;
  // the retry loop prints it once the destroy finally fails.
  const cdkOutput = createCdkOutput({ label: 'cdk destroy', verb: 'destroy' });
  // Each stack with its own Region: the monitoring stack is in us-east-1, whatever the app's Region.
  const listStacks = (): AssemblyStack[] =>
    selected.stacks
      .filter((stack) => inVerifiedAccount(stack, selected.account))
      .map(({ stackName, region }) => ({ stackName, region }));
  let eventsBefore: ReadonlyMap<string, string> = new Map();
  return {
    beforeAttempt: async () => {
      eventsBefore = await snapshotStackEvents(listStacks(), clients.cfnFor);
    },
    runDestroy: () => cdkOutput.run('npx', cdkArgs, { cwd: options.projectRoot, env: cdkEnv, deferSignals: true }),
    printRetainedOutput: () => cdkOutput.printRetained(),
    attemptOutput: () => cdkOutput.lastRunOutput(),
    listStacks,
    emptyBuckets: (stacks) => emptyUndeletedBuckets(stacks, eventsBefore, clients, selected.account),
    isThrottled: (stacks, since, previous) => destroyWasThrottled(stacks, since, previous, clients.cfnFor),
    deterministicFailure: () => deterministicDestroyFailure(cdkOutput.lastRunOutput()),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    // Another Amplify environment's stack (BLOCKS_AMPLIFY_ENV) is named for what it is.
    successLabel: getAmplifyEnvironment() ? `Amplify environment stack ${selected.stacks[0]?.stackName ?? ''}`.trim() : 'Production stack',
  };
}

/**
 * What `npm run destroy` says about an Amplify site once its stack is gone:
 * whether it still serves, and how to delete what was kept. Exported for tests.
 */
export function siteAfterDestroy(site: AmplifySiteSpec): string {
  const where = `--app ${site.app} --region ${site.region}`;
  const url = site.domains?.[0] ?? site.url;
  const logs = `Amplify's log groups /aws/amplifygen3/${site.app}/... stay; delete them with aws logs delete-log-group.`;
  if (site.existingApp) {
    return `\nℹ️  The existing Amplify app ${site.app} keeps serving its ${site.environment} site${url ? ` at ${url}` : ''}; its API is gone, so its API calls fail. The stack only set its variables. Delete the app with: aws amplifygen3 app delete ${where}`;
  }
  if (site.kept) {
    const what = site.environment === 'production' ? `app ${site.app}, its environments` : `environment ${site.environment} of ${site.app}`;
    const command =
      site.environment === 'production' ? `aws amplifygen3 app delete ${where}` : `aws amplifygen3 env delete --env ${site.environment} ${where}`;
    return [
      `\n⚠️  Kept (removalPolicy RETAIN): the Amplify ${what} and their IAM roles. The site still serves${url ? ` at ${url}` : ''}, and its API calls fail.`,
      `   The next npm run deploy of this app fails on them. Delete the ${site.environment === 'production' ? 'app' : 'environment'} with: ${command}`,
      `   and the roles in IAM (their names start with the stack name). ${logs}`,
    ].join('\n');
  }
  if (site.environment === 'preview') {
    return `\nℹ️  The preview environment of ${site.app} belongs to the production stack, and keeps its last site; its API is gone, so its API calls fail.`;
  }
  return `\n🗑️  Deleted the Amplify ${site.environment === 'production' ? `app ${site.app}` : `environment ${site.environment} of ${site.app}`} with the stack${url ? `: ${url} no longer serves` : ''}. ${logs}`;
}

/** The prefix of the other Amplify environments' stacks beside production's `<stackId>-prod`. */
const envStackPrefix = (productionStack: string) => `${productionStack.replace(/-prod$/, '')}-env-`;

/** The other Amplify environments' stacks (`<stackId>-env-<name>`) that exist, read with the destroy's credentials. */
async function environmentStacks(
  productionStack: string,
  region: string | undefined,
  credentials: ReturnType<typeof deploymentClientCredentials>,
): Promise<string[]> {
  const { CloudFormationClient, ListStacksCommand } = await import('@aws-sdk/client-cloudformation');
  const cfn = new CloudFormationClient({ ...(region ? { region } : {}), ...credentials });
  const prefix = envStackPrefix(productionStack);
  const found: string[] = [];
  try {
    let NextToken: string | undefined;
    do {
      const r = await cfn.send(new ListStacksCommand({ NextToken }));
      for (const st of r.StackSummaries ?? []) {
        if (st.StackName?.startsWith(prefix) && st.StackStatus !== 'DELETE_COMPLETE') found.push(st.StackName);
      }
      NextToken = r.NextToken;
    } while (NextToken);
  } finally {
    cfn.destroy();
  }
  return [...new Set(found)].sort();
}

/**
 * What a destroy that failed after removing the sites' variables says: the
 * stack is still deployed, but its site's environment lost `BLOCKS_API_URL`
 * until the next deploy. Undefined when no variables were removed. Exported for tests.
 */
export function variablesRemovedNote(removed: { site: Pick<AmplifySiteSpec, 'app' | 'environment'>; keys: string[] }[]): string | undefined {
  const done = removed.filter((r) => r.keys.length);
  if (!done.length) return undefined;
  const what = done.map((r) => `${r.keys.join(', ')} on ${r.site.environment} of ${r.site.app}`).join('; ');
  return (
    `\nℹ️  Before it failed, the destroy removed the variables the stack set on Amplify: ${what}. ` +
    'The site there builds without them until they are back. Run npm run destroy again to finish, or npm run deploy to keep the stack and restore them.'
  );
}

/** A site as the destroy needs it, from the assembly when the stack's outputs can't be read. */
function siteFromMetadata(m: AmplifySiteMetadata): AmplifySiteSpec {
  return {
    v: 1,
    ...(m.account ? { account: m.account } : {}),
    region: m.region,
    app: m.app,
    environment: m.environment,
    root: '.',
    exclude: [],
    onExternalDeployment: 'fail',
    allowGitDeploys: false,
    existingApp: m.existingApp,
    kept: m.kept,
    manageVariables: m.existingApp || m.environment !== 'production',
    variables: {},
    contextKey: m.contextKey,
    url: '',
  };
}

/**
 * Before `cdk destroy`: the Amplify sites of the stack, what may stop the
 * destroy, and the variables the stack set through the Amplify API, which are
 * removed now, while a failed destroy can still be run again. Every failure
 * to look something up fails closed, never open:
 * - the sites come from the stack's outputs, else from the assembly, so a
 *   failed `DescribeStacks` doesn't hide a site;
 * - a stack whose existence can't be read (AccessDenied, throttling) is
 *   treated as existing;
 * - production's destroy checks for the app's other environments whenever the
 *   stack may own its Amplify app: in Amplify's list of them, else among the
 *   stacks, and refuses when it can't check (another account, neither list).
 * A variable that can't be removed doesn't stop the destroy: it is named with
 * the command that removes it. Returns the sites. Exported for tests.
 */
export async function amplifyDestroyPreflight(o: {
  stack: string;
  /** The stack is in the account the credentials are for. */
  inAccount: boolean;
  account: string | undefined;
  /** Production's destroy, not another Amplify environment's. */
  primary: boolean;
  assemblySites: AmplifySiteMetadata[];
  exists(): Promise<boolean | undefined>;
  readOutputs(): Promise<Record<string, string>>;
  listEnvStacks(): Promise<string[]>;
  /**
   * Whether the stack may own an Amplify app by the signals that survive
   * removing `AmplifyHosting` from the code (see mayOwnAmplifyApp). Decides,
   * when the deployed stack can't be read, whether that read fails closed.
   */
  mayOwnApp(): boolean;
  /** With no local signal: whether the deployed template declares an Amplify app (undefined: unreadable). */
  templateOwnsApp?(): Promise<boolean | undefined>;
  /** The production apps known without the code or the outputs: `cdk.context.json`, then the deployed template. */
  knownApps?(): Promise<{ app: string; region: string }[]>;
  apis: SiteApiFactory;
  invocation?: string;
  log(line: string): void;
  warn(line: string): void;
  /** Filled with the variables removed, per site, for the note if `cdk destroy` then fails. */
  removed?: { site: AmplifySiteSpec; keys: string[] }[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<AmplifySiteSpec[]> {
  if (o.inAccount && (await o.exists()) === false) return [];
  const declared = o.assemblySites.map(siteFromMetadata);
  let sites = declared;
  // The deployed stack's sites couldn't be read: it may own an Amplify app the code no longer declares.
  let readFailed = !o.inAccount;
  if (o.inAccount) {
    try {
      sites = sitesFromOutputs(await retryOnThrottle(o.readOutputs, o.sleep));
    } catch (error) {
      readFailed = true;
      o.warn(
        `⚠️  Could not read the deployed Amplify sites of ${o.stack} (${error instanceof Error ? error.message : String(error)}); ` +
          `using the ones the CDK app declares${declared.length ? '' : ' (none)'}.`,
      );
    }
  }
  if (o.primary) {
    const owner = (s: AmplifySiteSpec) => s.environment === 'production' && !s.existingApp && !s.kept;
    // Either view saying the stack owns the app is enough: the code may have changed since the deploy.
    // An unreadable deployed stack counts as owning one when the signals that survive removing the
    // code say it may (a plain Hosting or API-only app is destroyed as before).
    let mayOwn = sites.some(owner) || declared.some(owner) || o.mayOwnApp();
    // No local signal, and the deployed stack couldn't be read: its template may still say. Read only
    // in the verified account: the destroy makes no AWS call of its own for a stack outside it.
    if (!mayOwn && readFailed && o.inAccount) mayOwn = (await o.templateOwnsApp?.()) === true;
    const ownsApp = sites.some(owner) || declared.some(owner) || (readFailed && mayOwn);
    if (!o.inAccount && mayOwn) {
      throw new Error(
        `Nothing was deleted. ${o.stack} owns an Amplify app, and isn't in the account these credentials are for (${o.account ?? 'unknown'}), ` +
          "so the destroy can't check that no other environment's stack still uses the app. Run it with credentials for the stack's account.",
      );
    }
    const owned = [...sites, ...declared].filter(owner);
    const blocked = ownsApp && o.inAccount && await productionDestroyRefusal({
      productionStack: o.stack,
      sites: readFailed ? undefined : owned,
      listEnvStacks: () => retryOnThrottle(o.listEnvStacks, o.sleep),
      // The code no longer names the app and the outputs couldn't be read: cdk.context.json or the deployed template may.
      appEnvironments: async () => appEnvironments(owned.length ? owned : ((await o.knownApps?.()) ?? []), o.apis, o.sleep),
      invocation: o.invocation,
      warn: o.warn,
    });
    if (blocked) throw new Error(blocked);
  }
  if (o.inAccount) {
    for (const site of sites.filter((s) => s.manageVariables)) {
      const api = o.apis(site.region);
      try {
        const { deleted, failed } = await removeSiteVariables(site, o.stack, api, o.log);
        if (deleted.length) o.removed?.push({ site, keys: deleted });
        const note = leftoverVariables(site, o.stack, failed);
        if (note) o.warn(note);
      } catch (error) {
        o.warn(
          `⚠️  Could not read the variables the stack set on Amplify environment ${site.environment} of ${site.app} ` +
            `(${error instanceof Error ? error.message : String(error)}). They are the keys listed in the variable ${ownedVariable(o.stack)}; ` +
            `see them with: aws amplifygen3 var list --app ${site.app} --env ${site.environment} --region ${site.region}`,
        );
      } finally {
        api.destroy();
      }
    }
  }
  return sites;
}

const ACCESS_DENIED = /^AccessDenied(Exception)?$|^UnauthorizedOperation$/;

/** The environments of each Amplify app the stack owns, from Amplify. Throws when an app's name isn't known or a list fails. */
async function appEnvironments(
  owned: { app: string; region: string }[],
  apis: SiteApiFactory,
  sleep?: (ms: number) => Promise<void>,
): Promise<AppEnvironments[]> {
  const apps = [...new Map(owned.map((s) => [`${s.region}\0${s.app}`, s])).values()];
  if (!apps.length) throw new Error("the app's name isn't known");
  const out: AppEnvironments[] = [];
  for (const s of apps) {
    const api = apis(s.region);
    try {
      if (!api.listEnvironments) throw new Error('cannot list environments');
      const list = api.listEnvironments.bind(api);
      out.push({ app: s.app, region: s.region, environments: await retryOnThrottle(() => list(s.app), sleep) });
    } finally {
      api.destroy();
    }
  }
  return out;
}

/** An Amplify app's environments: undefined when the app doesn't exist. */
export interface AppEnvironments {
  app: string;
  region: string;
  environments: string[] | undefined;
}

/**
 * Why production's destroy must not go ahead, or undefined. It checks for the
 * other environments' stacks when the stack owns its Amplify app (a production
 * site that isn't an existing app or kept), and also when `sites` is undefined
 * (the stack's outputs couldn't be read). Without permission to list the
 * stacks, it refuses and names the permission. Exported for tests.
 */
export async function productionDestroyRefusal(o: {
  productionStack: string;
  sites: AmplifySiteSpec[] | undefined;
  listEnvStacks: () => Promise<string[]>;
  /**
   * The environments of the apps the stack owns, from Amplify: what the destroy
   * would delete, whichever project's stack made them. When it fails (or the
   * app's name isn't known), the other environments' stacks are listed instead.
   */
  appEnvironments?: () => Promise<AppEnvironments[]>;
  invocation?: string;
  warn?: (line: string) => void;
}): Promise<string | undefined> {
  const ownsApp = o.sites === undefined || o.sites.some((s) => s.environment === 'production' && !s.existingApp && !s.kept);
  if (!ownsApp) return undefined;
  const prefix = envStackPrefix(o.productionStack);
  let apps: AppEnvironments[] | undefined;
  try {
    apps = await o.appEnvironments?.();
  } catch {
    apps = undefined;
  }
  if (apps) {
    // Preview is always in the app; its stack (which sets its variables) is found by its exact name.
    let preview: string[] = [];
    try {
      preview = (await o.listEnvStacks()).filter((st) => st === `${prefix}preview`);
    } catch (error) {
      // Amplify answered: preview's stack only sets variables there, so not knowing of it doesn't refuse.
      o.warn?.(
        `⚠️  Could not check whether preview's stack ${prefix}preview still exists (${error instanceof Error ? error.message : String(error)}). ` +
          `If it does, destroy it first: BLOCKS_AMPLIFY_ENV=preview ${o.invocation ?? 'npm run destroy'}`,
      );
    }
    return appEnvironmentBlockers(o.productionStack, apps, preview, o.invocation);
  }
  let envStacks: string[];
  try {
    // A sandbox of a user named "env" is <stackId>-env-<6 hex>, which no Amplify environment can be named.
    envStacks = (await o.listEnvStacks()).filter((st) => !SANDBOX_SHAPED.test(st.slice(prefix.length)));
  } catch (error) {
    const { name, message } = error instanceof Error ? error : { name: '', message: String(error) };
    const denied = ACCESS_DENIED.test(name) || /not authorized to perform: cloudformation:ListStacks/.test(message);
    return [
      `Nothing was deleted. Before destroying ${o.productionStack}, which can own an Amplify app with other environments in it, the destroy checks that ` +
        `no other environment's stack (${envStackPrefix(o.productionStack)}<name>) still exists, and ${denied ? 'these credentials may not list stacks' : `listing the stacks failed: ${message}`}.`,
      denied
        ? '  Allow cloudformation:ListStacks for this identity, then run the destroy again.'
        : '  Run the destroy again; if it keeps failing, check the network and the credentials.',
    ].join('\n');
  }
  return productionDestroyBlockers(o.productionStack, envStacks, o.invocation);
}

/** The suffix of a sandbox stack of a user named `env` (see getAmplifyEnvironment, which refuses the name). */
const SANDBOX_SHAPED = /^[0-9a-f]{6}$/;

/**
 * Why production's destroy must wait, from Amplify's list of each app's
 * environments: any besides production and preview, and preview's own stack.
 * Undefined when there is none. Exported for tests.
 */
export function appEnvironmentBlockers(
  productionStack: string,
  apps: AppEnvironments[],
  previewStack: string[],
  invocation = 'npm run destroy',
): string | undefined {
  const others = apps.flatMap((a) => (a.environments ?? []).filter((e) => e !== 'production' && e !== 'preview').map((env) => ({ ...a, env })));
  if (!others.length && !previewStack.length) return undefined;
  const named = (env: string) => {
    try {
      return getAmplifyEnvironment({ BLOCKS_AMPLIFY_ENV: env }) === env;
    } catch {
      return false;
    }
  };
  const lines = [
    `${productionStack} owns the Amplify app, and destroying it deletes the app with every environment in it, but ` +
      [
        ...(others.length ? [`the app still has ${others.length === 1 ? 'this environment' : 'these environments'}: ${others.map((x) => `${x.env} (${x.app})`).join(', ')}`] : []),
        ...(previewStack.length ? [`preview still has its stack: ${previewStack.join(', ')}`] : []),
      ].join(', and ') +
      '.',
    'Nothing was deleted. Delete them first, then destroy production again. An environment deployed by a stack: run, from the project that deployed it,',
    ...[...(previewStack.length ? ['preview'] : []), ...others.map((x) => x.env).filter(named)].map((n) => `  BLOCKS_AMPLIFY_ENV=${n} ${invocation}`),
    ...(others.length
      ? ['An environment no stack made:', ...others.map((x) => `  aws amplifygen3 env delete --env ${x.env} --app ${x.app} --region ${x.region}`)]
      : []),
  ];
  return lines.join('\n');
}

/**
 * Why production's destroy must wait, or undefined: the other Amplify
 * environments' stacks still exist, and deleting the app would delete their
 * environments under them. Exported for tests.
 */
export function productionDestroyBlockers(productionStack: string, envStacks: string[], invocation = 'npm run destroy'): string | undefined {
  if (!envStacks.length) return undefined;
  const prefix = envStackPrefix(productionStack);
  const names = envStacks.map((st) => st.slice(prefix.length));
  return [
    `${productionStack} owns the Amplify app, and destroying it deletes the app with every environment in it, but ${envStacks.length === 1 ? 'this environment still has its stack' : 'these environments still have their stacks'}: ${envStacks.join(', ')}.`,
    `Nothing was deleted. Destroy ${envStacks.length === 1 ? 'it' : 'them'} first, then production again:`,
    ...names.map((n) => `  BLOCKS_AMPLIFY_ENV=${n} ${invocation}`),
  ].join('\n');
}
