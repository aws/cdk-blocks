// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom-resource handler that deploys a site to an AWS Amplify environment
 * as part of a CloudFormation deploy (see `AmplifySiteDeploy`).
 *
 * Runs under the CDK provider framework as both `onEvent` and `isComplete`:
 * `onEvent` starts (or skips, or promotes) a deployment and returns at once;
 * `isComplete` polls it, so a build is not bounded by Lambda's 15 minutes.
 *
 * Ownership rules (the reason this file exists, more than the API calls):
 *
 * - Every deployment this stack makes carries a marker in its description,
 *   `cdk-blocks:<stack>:<key>`, where `<key>` hashes the site source and the
 *   variables it was deployed with. That is how a later deploy tells its own
 *   deployments from ones made with `aws amplifygen3 deploy`, a Git push, the
 *   console, or `aws amplifygen3 rollback`.
 * - Before deploying, the handler checks what is LIVE. If the live deployment
 *   is not the one this stack last made, someone changed the site outside the
 *   stack. With `OnExternalDeployment: 'fail'` (the default) the deploy stops
 *   and says so, rather than overwriting a rollback or a teammate's deploy.
 *   `'deploy'` overwrites it and records a warning.
 * - Deployments still running when a deploy starts are checked too: someone
 *   else's counts as an external change (and, with `'deploy'`, is waited for
 *   so it can't go live after ours). This stack's own, from an abandoned
 *   attempt or the forward update a rollback undoes, is cancelled
 *   (DeleteDeployment stops a build, and it never goes live).
 * - While this stack's deployment builds, each poll checks the environment. A
 *   rollback or promotion in Amplify meanwhile cancels our build, with `'fail'`,
 *   and the deploy fails. Amplify promotes a finished build by itself, so a
 *   change made in the last poll interval (10 s) before ours finishes is seen
 *   only afterwards: the deploy then puts that one back and fails. Once done,
 *   the environment must serve what this deploy decided.
 * - A target this stack already deployed successfully (reverting the source) is
 *   PROMOTED by moving the environment alias, not rebuilt.
 * - A CloudFormation rollback (the stack's status ends in ROLLBACK_IN_PROGRESS)
 *   never fails and never builds: it promotes the earlier deployment, or, when
 *   what is live isn't this stack's (with `'fail'`) or the earlier deployment
 *   is gone, leaves the site as it is. A missing environment, a routing error
 *   or a missing URL is a warning in a rollback, never a failure.
 * - Git deploy triggers turned back on outside the stack are reported as a
 *   warning (CloudFormation re-applies the stack's setting only when the app
 *   resource changes).
 * - The environment must have an https URL: the API's Origin check is built
 *   from it, and an empty one would turn the check off.
 * - Delete does nothing to deployments: they belong to the app, and go with it.
 * - With `ManageVariables` (a preview stack, whose environment is declared in
 *   the production stack's app), the handler sets the environment's variables
 *   itself, before deploying: it puts the declared ones and deletes only the
 *   ones it declared before and no longer does, on that one environment. Delete
 *   removes the ones it declared. Other environments, and variables set with
 *   `aws amplifygen3 var set`, are never touched. A refused deploy changes none.
 * - With `ExistingApp` (an app created outside any stack), the stack's first
 *   deploy (a Create) takes the site over: a finished deployment that no stack
 *   made is replaced, with a log line, instead of refused. One still running is
 *   refused as usual. Every later deploy follows the rules above.
 * - The physical ID is `<app>/<environment>` and never changes on Update, so
 *   CloudFormation never issues a Delete for a "replaced" resource.
 */
import { createHash } from 'node:crypto';

/** The marker prefix on deployments this handler makes. */
export const MARKER_PREFIX = 'cdk-blocks';
/** What to do when the live deployment was not made by this stack's last deploy. */
export type OnExternalDeployment = 'fail' | 'deploy';

/** The custom resource's properties, as CloudFormation passes them (all strings). */
export type SiteDeployProps = {
  AppName: string;
  EnvironmentName: string;
  /** Bucket and key of the zipped site source (a CDK file asset). */
  SourceBucket: string;
  SourceKey: string;
  /** The asset hash of the site source. */
  SourceHash: string;
  /** JSON of the environment's variables, resolved by CloudFormation. Part of the deploy key. */
  Variables?: string;
  StackName: string;
  OnExternalDeployment?: OnExternalDeployment;
  /** 'true' when this stack sets the environment's variables itself (a preview stack). */
  ManageVariables?: string;
  /** 'true' when Git pushes and pull requests may deploy to the environment (allowGitDeploys). */
  AllowGitDeploys?: string;
  /** 'true' when the app was created outside any stack: the first deploy takes the site over. */
  ExistingApp?: string;
};

type CfnEvent = {
  RequestType: 'Create' | 'Update' | 'Delete';
  PhysicalResourceId?: string;
  ResourceProperties: SiteDeployProps & { ServiceToken?: string };
  OldResourceProperties?: SiteDeployProps;
  /** Present on isComplete calls: what onEvent returned. */
  Data?: Record<string, string>;
};

type Deployment = {
  DeploymentId: string;
  Status: string;
  Description?: string;
  DomainName?: string;
  StatusReason?: string;
  StatusReasonCode?: string;
  DeploymentArn?: string;
};
type Alias = { AliasName: string; Type: string; Url?: string; RoutingConfig?: { DeploymentId: string; Weight: number }[] };

/** The Amplify, S3 and CloudFormation calls the handler makes. Injected so tests can fake them. */
export type SiteDeployApi = {
  /** The environment, or undefined when the app or the environment doesn't exist. */
  getEnvironment(app: string, env: string): Promise<{ gitTriggers: string[]; roleArn?: string } | undefined>;
  listDeployments(app: string, env: string): Promise<Deployment[]>;
  getDeployment(app: string, env: string, id: string): Promise<Deployment>;
  listAliases(app: string, env: string): Promise<Alias[]>;
  routeAlias(app: string, env: string, alias: string, deploymentId: string): Promise<void>;
  getSource(bucket: string, key: string): Promise<Uint8Array>;
  createSourceUpload(digest: string): Promise<{ SourceUploadId: string; UploadUrl: string }>;
  putUpload(url: string, body: Uint8Array, digest: string): Promise<void>;
  createDeployment(app: string, env: string, uploadId: string, description: string, tags: Record<string, string>): Promise<Deployment>;
  /** Delete a deployment. On one still building, this cancels it: it never goes live. */
  deleteDeployment(app: string, env: string, id: string): Promise<void>;
  /** The stack's status, e.g. UPDATE_ROLLBACK_IN_PROGRESS; undefined when it can't be read. */
  stackStatus(stack: string): Promise<string | undefined>;
  /** Put (add or overwrite) these variables on one environment. */
  putVariables(app: string, env: string, vars: Record<string, string>): Promise<void>;
  /** Delete these variables from one environment; a missing app, environment or key is not an error. */
  deleteVariables(app: string, env: string, keys: string[]): Promise<void>;
  log(line: string): void;
};

/** The deploy key: what makes two deployments of this stack the same site. */
export function deployKey(p: Pick<SiteDeployProps, 'SourceHash' | 'Variables'>): string {
  return createHash('sha256').update(`${p.SourceHash}\0${p.Variables ?? ''}`).digest('hex').slice(0, 16);
}

/**
 * The description this stack puts on a deployment (Amplify allows 256
 * characters). A stack name too long to fit is hashed, so the key is never cut.
 */
export function marker(stack: string, key: string): string {
  return `${stackPrefix(stack)}${key}`;
}
function stackPrefix(stack: string): string {
  const full = `${MARKER_PREFIX}:${stack}:`;
  return full.length + 16 <= 256 ? full : `${MARKER_PREFIX}:${createHash('sha256').update(stack).digest('hex').slice(0, 32)}:`;
}

function parseVariables(json: string | undefined): Record<string, string> {
  if (!json) return {};
  const v = JSON.parse(json) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
}

/**
 * Set a preview stack's variables on its own environment: put what is declared
 * now, delete what was declared before and no longer is. Only for stacks with
 * ManageVariables; the production and custom stacks declare theirs in the template.
 */
async function syncVariables(event: CfnEvent, api: SiteDeployApi): Promise<void> {
  const p = event.ResourceProperties;
  if (p.ManageVariables !== 'true') return;
  const next = parseVariables(p.Variables);
  const old = event.RequestType === 'Update' && event.OldResourceProperties?.ManageVariables === 'true' ? parseVariables(event.OldResourceProperties.Variables) : {};
  const removed = Object.keys(old).filter((k) => !(k in next));
  if (Object.keys(next).length) await api.putVariables(p.AppName, p.EnvironmentName, next);
  if (removed.length) await api.deleteVariables(p.AppName, p.EnvironmentName, removed);
  api.log(`Set ${Object.keys(next).length} variable(s) on ${p.EnvironmentName}${removed.length ? `, removed ${removed.join(', ')}` : ''}.`);
}

const physicalId = (p: SiteDeployProps) => `${p.AppName}/${p.EnvironmentName}`;

/** The environment's own alias: the one that serves its default URL. */
const envAlias = (aliases: Alias[], env: string) => aliases.find((a) => a.Type === 'ENVIRONMENT') ?? aliases.find((a) => a.AliasName === env);

/** The alias's routes that take traffic. */
const liveRoutes = (alias: Alias | undefined) => (alias?.RoutingConfig ?? []).filter((r) => r.Weight > 0);

const SUCCEEDED = 'SUCCEEDED';
const FAILED = new Set(['FAILED', 'CANCELLED', 'EXPIRED']);
const inFlight = (d: Deployment) => d.Status !== SUCCEEDED && !FAILED.has(d.Status);

/**
 * Why what is live is not the one this stack expects, or undefined when it is
 * (or when nothing is live yet on a Create). `live` holds each deployment that
 * takes traffic, with its description.
 */
export function externalChange(o: {
  stack: string;
  live: { DeploymentId: string; Description?: string }[];
  /** Keys whose deployments may be live: the one deployed last, and the one being deployed. */
  expectedKeys: (string | undefined)[];
}): string | undefined {
  if (o.live.length === 0) return undefined;
  const expected = new Set(o.expectedKeys.filter((k): k is string => !!k).map((k) => marker(o.stack, k)));
  const ours = (d: { Description?: string }) => (d.Description ?? '').startsWith(stackPrefix(o.stack));
  if (o.live.length > 1) {
    if (o.live.every(ours) && o.live.some((d) => expected.has(d.Description ?? ''))) return undefined;
    return `Traffic is split between deployments ${o.live.map((d) => d.DeploymentId).join(', ')} (a gradual rollout), not all of them this stack's.`;
  }
  const [d] = o.live;
  if (expected.has(d.Description ?? '')) return undefined;
  if (ours(d)) {
    return `Deployment ${d.DeploymentId} is live, but it is not the one this stack deployed last. It was made by this stack earlier, so the site was most likely rolled back in Amplify.`;
  }
  return `Deployment ${d.DeploymentId} is live, and it was not made by this stack (description: ${JSON.stringify(d.Description || 'none')}). It was deployed with the Amplify CLI, a Git push or the console, or rolled back to.`;
}

/** Amplify refuses a routing change while another is in flight: try again on the next poll. */
const isConflict = (e: unknown) => (e as { name?: string }).name === 'ConflictException';

const isNotFound = (e: unknown) => (e as { name?: string }).name === 'ResourceNotFoundException';

/** A deployment's status, or 'GONE' when Amplify no longer has it (pruned, or cancelled). */
async function statusOf(api: SiteDeployApi, app: string, env: string, id: string): Promise<string> {
  try {
    return (await api.getDeployment(app, env, id)).Status;
  } catch (e) {
    if (isNotFound(e)) return 'GONE';
    throw e;
  }
}

const refusal = (why: string) =>
  new Error(
    `${why} Deploying would replace it. The site was not changed. ` +
      `If the stack's version should win, set onExternalDeployment: 'deploy' on the construct and deploy again. ` +
      `Otherwise bring the site source in this stack up to date with what is live first.`,
  );

/** onEvent: start, promote or skip a deployment. */
export async function onEvent(event: CfnEvent, api: SiteDeployApi): Promise<{ PhysicalResourceId: string; Data?: Record<string, string> }> {
  const p = event.ResourceProperties;
  if (event.RequestType === 'Delete') {
    // Deployments belong to the app; removing the stack's record of them leaves them be.
    api.log(`Left the deployments of ${physicalId(p)} in place: they go with the Amplify app.`);
    // A preview stack takes back the variables it set (and only those). It deletes
    // by key: a key it declared and someone later set again with `var set` goes too.
    if (p.ManageVariables === 'true') {
      const keys = Object.keys(parseVariables(p.Variables));
      if (keys.length) await api.deleteVariables(p.AppName, p.EnvironmentName, keys);
    }
    return { PhysicalResourceId: event.PhysicalResourceId ?? physicalId(p) };
  }
  const id = event.RequestType === 'Update' && event.PhysicalResourceId ? event.PhysicalResourceId : physicalId(p);
  const app = p.AppName;
  const env = p.EnvironmentName;
  const key = deployKey(p);
  const target = marker(p.StackName, key);
  const expectedKey = event.RequestType === 'Update' && event.OldResourceProperties ? deployKey(event.OldResourceProperties) : undefined;
  const policy: OnExternalDeployment = p.OnExternalDeployment === 'deploy' ? 'deploy' : 'fail';
  // A CloudFormation rollback arrives as an Update back to the old properties.
  // It must never fail and never build; a forward update follows the policy.
  const status = event.RequestType === 'Update' ? await api.stackStatus(p.StackName) : undefined;
  if (event.RequestType === 'Update' && !status) api.log(`WARNING: could not read the status of stack ${p.StackName}; treating this as a forward update.`);
  const rollback = /ROLLBACK_IN_PROGRESS$/.test(status ?? '');

  // A preview or custom environment's stack deploys into an app the production
  // stack owns. Say so, rather than failing on the first Amplify call. A
  // rollback never fails: it leaves things as they are.
  const environment = await api.getEnvironment(app, env);
  if (!environment && rollback) {
    const warning = `Amplify app "${app}" has no environment "${env}"; the rollback left the site as it is.`;
    api.log(`WARNING: ${warning}`);
    return { PhysicalResourceId: id, Data: { DeploymentId: '', Action: 'none', Warning: warning, Rollback: 'true', LiveAtStart: '', Policy: 'fail' } };
  }
  if (!environment) {
    throw new Error(
      p.ExistingApp === 'true'
        ? `Amplify app "${app}" has no environment "${env}" in this Region. existingApp is set, so the stack doesn't create the app: ` +
            `create it first (aws amplifygen3 create), check the stack's Region, or remove existingApp to let the stack create the app.`
        : `Amplify app "${app}" has no environment "${env}". The production stack owns the app and its preview environment, ` +
            `and a custom environment's stack creates that environment: deploy the production stack first.`,
    );
  }

  const [deployments, aliases] = await Promise.all([api.listDeployments(app, env), api.listAliases(app, env)]);
  const alias = envAlias(aliases, env);
  const routes = liveRoutes(alias);
  // Read the live deployments directly: the list may not reach back to them.
  const live = await Promise.all(routes.map((r) => api.getDeployment(app, env, r.DeploymentId)));
  const liveAtStart = routes.map((r) => r.DeploymentId).join(',');
  // Git triggers are turned off by the stack's declaration of the environment,
  // which CloudFormation re-applies only when that resource changes. Say so when
  // they were turned back on outside the stack (e.g. by reconnecting a repo).
  const gitWarning =
    p.AllowGitDeploys !== 'true' && environment.gitTriggers.length
      ? `Git deploy triggers (${environment.gitTriggers.join(', ')}) are on for ${env}, set outside the stack: pushes deploy without it, and each one stops the next stack deploy. They go off when the stack next updates the app; turn them off now with: aws amplifygen3 env edit --env ${env} --deploy-on-push disable --deploy-on-pull-request disable --deploy-on-fork-pull-request disable`
      : '';
  if (gitWarning) api.log(`WARNING: ${gitWarning}`);
  const join = (...w: string[]) => w.filter(Boolean).join(' ');
  const data = (o: Record<string, string>) => ({ LiveAtStart: liveAtStart, Policy: policy, UrlAtStart: alias?.Url ?? '', RoleArn: environment.roleArn ?? '', ...(rollback ? { Rollback: 'true' } : {}), ...o, Warning: join(o.Warning ?? '', gitWarning) });

  // Deployments still running when this deploy starts: ours from an earlier,
  // abandoned attempt (a timeout, or the forward update this rollback undoes),
  // or someone else's. Any of them would go live when it finishes. Ours are
  // cancelled; someone else's are an external change, waited for with 'deploy'.
  const running = deployments.filter(inFlight);
  const sameTarget = running.find((d) => d.Description === target);
  const others = running.filter((d) => d.Description !== target);
  const othersExternal = others.filter((d) => !(d.Description ?? '').startsWith(stackPrefix(p.StackName)));
  const abandoned = others.filter((x) => !othersExternal.includes(x));
  for (const d of abandoned) {
    try {
      await api.deleteDeployment(app, env, d.DeploymentId);
      api.log(`Cancelled this stack's abandoned deployment ${d.DeploymentId} (${d.Description}).`);
    } catch (e) {
      // Not fatal: isComplete waits for it and routes back if it goes live.
      api.log(`WARNING: could not cancel ${d.DeploymentId}: ${(e as Error).message}`);
    }
  }
  // isComplete waits for both: someone else's (with 'deploy'), and ours in case the cancel didn't take.
  const waitFor = others.map((d) => d.DeploymentId).join(',');
  const abandonedIds = abandoned.map((d) => d.DeploymentId).join(',');

  if (live.length === 1 && live[0].Description === target && othersExternal.length === 0) {
    api.log(`Deployment ${live[0].DeploymentId} for this source is already live.`);
    await syncVariables(event, api);
    return { PhysicalResourceId: id, Data: data({ DeploymentId: live[0].DeploymentId, Action: 'none', WaitFor: waitFor, Abandoned: abandonedIds }) };
  }

  let external = externalChange({ stack: p.StackName, live, expectedKeys: [key, expectedKey] });
  // An existing app's first stack deploy takes over the site it already serves.
  // A deployment of another stack's, or one still running, is still refused.
  const isStacks = (d: { Description?: string }) => (d.Description ?? '').startsWith(`${MARKER_PREFIX}:`);
  if (external && event.RequestType === 'Create' && p.ExistingApp === 'true' && !live.some(isStacks)) {
    api.log(`Taking over the site of the existing app: deployment ${live.map((d) => d.DeploymentId).join(', ')} is live and will be replaced.`);
    external = undefined;
  }
  if (!external && othersExternal.length) {
    external = `Deployment ${othersExternal.map((d) => d.DeploymentId).join(', ')} is in progress and was not made by this stack.`;
  }

  if (rollback) {
    const previous = deployments.find((d) => d.Description === target && d.Status === SUCCEEDED);
    if (external && policy === 'fail') {
      const warning = `${external} The stack rolled back and left the site as it is.`;
      api.log(`WARNING: ${warning}`);
      await syncVariables(event, api);
      return { PhysicalResourceId: id, Data: data({ DeploymentId: '', Action: 'none', Warning: warning, WaitFor: waitFor, Abandoned: abandonedIds }) };
    }
    if (!previous || !alias) {
      const warning = `The stack's earlier deployment for this source is gone, so the rollback left the site as it is.`;
      api.log(`WARNING: ${warning}`);
      await syncVariables(event, api);
      return { PhysicalResourceId: id, Data: data({ DeploymentId: '', Action: 'none', Warning: warning, WaitFor: waitFor, Abandoned: abandonedIds }) };
    }
    // isComplete routes to it once nothing that was running can still go live (and retries a routing conflict).
    const warning = external ? `${external} It was replaced by this stack's earlier deployment ${previous.DeploymentId}.` : '';
    if (warning) api.log(`WARNING: ${warning}`);
    api.log(`Rollback: will promote deployment ${previous.DeploymentId} (${target}).`);
    await syncVariables(event, api);
    return { PhysicalResourceId: id, Data: data({ DeploymentId: previous.DeploymentId, Action: 'promote', Warning: warning, WaitFor: waitFor, Abandoned: abandonedIds }) };
  }

  if (external && policy === 'fail') {
    const e = refusal(external);
    if (abandoned.length) e.message += ` (This stack's abandoned, never-live deployment ${abandoned.map((d) => d.DeploymentId).join(', ')} was cancelled.)`;
    throw e;
  }
  const warning = external ? `${external} It was replaced, because onExternalDeployment is 'deploy'.` : '';
  if (warning) api.log(`WARNING: ${warning}`);

  // A retry of this same deploy: follow the deployment it already started.
  if (sameTarget) {
    api.log(`Deployment ${sameTarget.DeploymentId} for this source is already running; following it.`);
    await syncVariables(event, api);
    return { PhysicalResourceId: id, Data: data({ DeploymentId: sameTarget.DeploymentId, Action: 'deploy', Warning: warning, WaitFor: waitFor, Abandoned: abandonedIds }) };
  }

  // A target this stack already built (a reverted source): move traffic back to it, never rebuild.
  const previous = deployments.find((d) => d.Description === target && d.Status === SUCCEEDED);
  if (previous && alias) {
    await api.routeAlias(app, env, alias.AliasName, previous.DeploymentId);
    api.log(`Promoted deployment ${previous.DeploymentId} (${target}).`);
    await syncVariables(event, api);
    return { PhysicalResourceId: id, Data: data({ DeploymentId: previous.DeploymentId, Action: 'promote', Warning: warning, WaitFor: waitFor, Abandoned: abandonedIds }) };
  }

  // Before the build, which reads them.
  await syncVariables(event, api);
  const source = await api.getSource(p.SourceBucket, p.SourceKey);
  const digest = createHash('sha256').update(source).digest('base64');
  const upload = await api.createSourceUpload(digest);
  await api.putUpload(upload.UploadUrl, source, digest);
  const created = await api.createDeployment(app, env, upload.SourceUploadId, target, {
    'cdk-blocks:stack': p.StackName,
    'cdk-blocks:deploy-key': key,
  });
  api.log(`Started deployment ${created.DeploymentId} (${target}).`);
  return { PhysicalResourceId: id, Data: data({ DeploymentId: created.DeploymentId, Action: 'deploy', Warning: warning, WaitFor: waitFor, Abandoned: abandonedIds }) };
}

/**
 * isComplete: done once this stack's deployment has succeeded, every deployment
 * that was running when it started has finished, and the environment serves
 * what this deploy decided. Throws when the build failed, when the site was
 * changed outside the stack while it ran (with 'fail'), or when Amplify gives no
 * https URL (the API's Origin check would otherwise be turned off).
 */
export async function isComplete(event: CfnEvent, api: SiteDeployApi): Promise<{ IsComplete: boolean; Data?: Record<string, string> }> {
  if (event.RequestType === 'Delete') return { IsComplete: true };
  const p = event.ResourceProperties;
  const app = p.AppName;
  const env = p.EnvironmentName;
  const data = event.Data ?? {};
  const action = data.Action ?? 'deploy';
  const ours = data.DeploymentId ?? '';
  const policy = data.Policy === 'deploy' ? 'deploy' : 'fail';
  // A rollback never fails: what would stop a forward deploy is a warning here.
  const rollback = data.Rollback === 'true';
  const warnings: string[] = data.Warning ? [data.Warning] : [];
  const warn = (w: string) => {
    api.log(`WARNING: ${w}`);
    warnings.push(w);
  };
  const liveAtStart = new Set((data.LiveAtStart ?? '').split(',').filter(Boolean));
  // This stack's abandoned deployments: if one goes live (its cancel didn't take), it isn't a change made outside the stack.
  const abandoned = new Set((data.Abandoned ?? '').split(',').filter(Boolean));
  if (action !== 'none' && !ours) throw new Error('isComplete was called without a DeploymentId from onEvent.');

  const d = ours ? await api.getDeployment(app, env, ours) : undefined;
  if (d && FAILED.has(d.Status)) {
    throw new Error(
      `Amplify deployment ${ours} ${d.Status}${d.StatusReasonCode ? ` (${d.StatusReasonCode})` : ''}: ${cleanReason(d.StatusReason)}. ` +
        `The site still serves the previous deployment. See: aws amplifygen3 logs --app ${app} --env ${env} --log-type deployment --deployment-id ${ours}`,
    );
  }
  const alias = envAlias(await api.listAliases(app, env), env);
  const liveNow = liveRoutes(alias).map((r) => r.DeploymentId);
  const changedOutside = liveNow.some((x) => x !== ours && !liveAtStart.has(x) && !abandoned.has(x));
  const externalLive = () => liveNow.filter((x) => x !== ours && !abandoned.has(x));

  /**
   * Keep what was made live outside the stack, and make sure ours never goes
   * live: re-read the alias right before deleting ours (Amplify may have just
   * promoted it), and route back to theirs if ours is live. Then fail.
   * Nothing is left of the race: Amplify refuses to delete a deployment the
   * alias still routes to (ConflictException, verified live), so if ours is
   * promoted between the re-read and the delete, the delete fails as a
   * conflict and the next poll routes back and tries again.
   */
  const keepTheirs = async (theirs: string[], what: string): Promise<{ IsComplete: false } | never> => {
    let note = '';
    try {
      const fresh = liveRoutes(envAlias(await api.listAliases(app, env), env)).map((r) => r.DeploymentId);
      if (fresh.includes(ours) && alias && theirs.length === 1) {
        await api.routeAlias(app, env, alias.AliasName, theirs[0]);
        api.log(`Amplify had just promoted ${ours}; routed back to ${theirs[0]}.`);
      }
      if (!fresh.includes(ours) || theirs.length === 1) await api.deleteDeployment(app, env, ours);
      else api.log(`WARNING: ${ours} is live in a traffic split with ${theirs.join(', ')} made outside the stack, so it was left as it is; adjust the split in Amplify.`);
    } catch (e) {
      if (isConflict(e)) {
        api.log('Routing is changing; trying again on the next poll.');
        return { IsComplete: false };
      }
      note = ` (Removing ${ours} failed: ${(e as Error).message}; remove it with the Amplify console if it is still there.)`;
    }
    throw new Error(
      `Deployment ${theirs.join(', ')} went live outside the stack while this stack's deployment ${ours} was building. ` +
        `It was kept live, and ${ours} was ${what}.${note} If the stack's version should win, set onExternalDeployment: 'deploy' and deploy again.`,
    );
  };

  if (action === 'deploy' && d && d.Status !== SUCCEEDED) {
    // Still building. A rollback or promotion in Amplify meanwhile would be
    // overwritten when ours goes live: cancel ours, keep theirs.
    if (changedOutside && policy === 'fail') return keepTheirs(externalLive(), 'cancelled');
    return { IsComplete: false };
  }
  // Deployments that were running at the start would go live when they finish: wait for them.
  for (const w of (data.WaitFor ?? '').split(',').filter(Boolean)) {
    const st = await statusOf(api, app, env, w);
    if (st !== 'GONE' && inFlight({ DeploymentId: w, Status: st })) return { IsComplete: false };
  }

  if (action === 'deploy' && d && changedOutside && policy === 'fail') {
    // Ours finished within one poll of a change made in Amplify. If Amplify
    // hasn't promoted ours, delete it so it never is; then keep theirs.
    return keepTheirs(externalLive(), 'removed');
  }

  // What this deploy decided must be what is live: ours after a deploy or a
  // promotion; after a rollback that left the site as it was, what was live at
  // the start, if one of this stack's abandoned builds replaced it.
  const abandonedLive = action === 'none' && liveNow.some((x) => abandoned.has(x));
  const want = action !== 'none' ? ours : abandonedLive && liveAtStart.size === 1 ? [...liveAtStart][0] : '';
  if (abandonedLive && liveAtStart.size > 1) {
    // Traffic was split at the start (someone else's gradual rollout): there is no one deployment to put back.
    warn(`This stack's abandoned deployment ${liveNow.filter((x) => abandoned.has(x)).join(', ')} went live, and traffic was split before (${[...liveAtStart].join(', ')}), so the rollback left it; restore the rollout in Amplify.`);
  }
  if (want && alias && !(liveNow.length === 1 && liveNow[0] === want)) {
    try {
      await api.routeAlias(app, env, alias.AliasName, want);
      api.log(`Routed the environment to ${want}: ${liveNow.join(', ') || 'nothing'} was live.`);
    } catch (e) {
      if (isConflict(e)) {
        api.log(`Routing is changing (Amplify may be promoting a deployment itself); trying again on the next poll.`);
        return { IsComplete: false };
      }
      if (!rollback) throw e;
      warn(`The rollback could not route the environment to ${want}: ${(e as Error).message}`);
    }
  }

  const valid = (u: string | undefined) => !!u && /^https:\/\/[^/\s]+/.test(u);
  let url = alias?.Url ?? '';
  if (!valid(url)) {
    if (!rollback) {
      throw new Error(
        `Amplify returned no https URL for environment ${env} of ${app} (got ${JSON.stringify(url)}). ` +
          `The API's Origin check needs it, so the deploy stops rather than accept any origin.`,
      );
    }
    // Never an empty origin (that turns the Origin check off): the URL read at
    // the start; else production's default host, or for other environments a
    // host that matches nothing (fails closed until the next deploy).
    const fallback = valid(data.UrlAtStart)
      ? data.UrlAtStart!
      : env === 'production'
        ? `https://${app}.amplify.app`
        : `https://${env}.${app}.invalid`;
    warn(`Amplify returned no https URL for ${env} during the rollback; used ${fallback}.`);
    url = fallback;
  }
  const liveId = want || (action === 'none' ? (liveNow[0] ?? '') : ours);
  return {
    IsComplete: true,
    Data: {
      DeploymentId: liveId,
      Action: action,
      Warning: warnings.join(' '),
      Url: url.replace(/\/+$/, ''),
      DeploymentUrl: d?.DomainName ?? '',
      RoleArn: data.RoleArn ?? '',
    },
  };
}

/**
 * A build failure reason fit for a CloudFormation status reason: Amplify's
 * carries the build log's ANSI colors, and a control character in a resource's
 * status reason makes CloudFormation's DescribeStackEvents fail for the stack.
 */
export function cleanReason(reason: string | undefined): string {
  if (!reason) return 'no reason given';
  const text = reason
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}
