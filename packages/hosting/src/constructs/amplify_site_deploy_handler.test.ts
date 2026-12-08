// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanReason, deployKey, isComplete, marker, onEvent, type SiteDeployApi, type SiteDeployProps } from './amplify_site_deploy_handler.js';

const STACK = 'my-app-abc123-prod';
const base: SiteDeployProps = {
  AppName: 'my-app',
  EnvironmentName: 'production',
  SourceBucket: 'assets',
  SourceKey: 'site.zip',
  SourceHash: 'hash-a',
  Variables: '{"BLOCKS_API_URL":"https://api.example/cdk-blocks/api"}',
  StackName: STACK,
};
const propsB: SiteDeployProps = { ...base, SourceHash: 'hash-b' };
const ours = (p: SiteDeployProps) => marker(STACK, deployKey(p));

type Dep = { DeploymentId: string; Status: string; Description?: string };

/**
 * A fake Amplify environment: its deployments, the alias's routes, tags, the
 * stack's status, and every call made. `hidden` deployments are readable with
 * getDeployment but missing from the (truncated) list.
 */
function fakeApi(
  o: {
    deployments?: Dep[];
    hidden?: Dep[];
    live?: string | { DeploymentId: string; Weight: number }[];
    status?: string[];
    stackStatus?: string;
    url?: string;
    exists?: boolean;
    gitTriggers?: string[];
    roleArn?: string;
    /** Make deleteDeployment fail, as if the cancel didn't take. */
    deleteFails?: boolean;
  } = {},
) {
  const deployments = [...(o.deployments ?? [])];
  const hidden = [...(o.hidden ?? [])];
  let routes = typeof o.live === 'string' ? [{ DeploymentId: o.live, Weight: 100 }] : [...(o.live ?? [])];
  const calls: string[] = [];
  const statuses = [...(o.status ?? ['SUCCEEDED'])];
  const logs: string[] = [];
  let stackStatus = o.stackStatus ?? 'UPDATE_IN_PROGRESS';
  const find = (id: string) => deployments.find((d) => d.DeploymentId === id) ?? hidden.find((d) => d.DeploymentId === id);
  const api: SiteDeployApi = {
    async getEnvironment(_a, env) { calls.push(`getEnvironment ${env}`); return (o.exists ?? true) ? { gitTriggers: o.gitTriggers ?? [], roleArn: o.roleArn } : undefined; },
    async listDeployments() { calls.push('listDeployments'); return deployments; },
    async getDeployment(_a, _e, id) {
      calls.push(`getDeployment ${id}`);
      const known = find(id);
      if (known?.Status === 'GONE') throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
      const s = known ? known.Status : statuses.length > 1 ? statuses.shift()! : statuses[0];
      return { ...(known ?? {}), DeploymentId: id, Status: s, DeploymentArn: `arn:dep/${id}`, DomainName: `https://${id}--my-app.amplify.app`, StatusReason: s === 'FAILED' ? 'npm run build failed' : undefined, StatusReasonCode: s === 'FAILED' ? 'BUILD_FAILED' : undefined };
    },
    async listAliases() {
      calls.push('listAliases');
      return [{ AliasName: 'production', Type: 'ENVIRONMENT', Url: o.url ?? 'https://my-app.amplify.app', RoutingConfig: routes }];
    },
    async routeAlias(_a, _e, alias, id) { calls.push(`routeAlias ${alias} ${id}`); routes = [{ DeploymentId: id, Weight: 100 }]; },
    async getSource() { calls.push('getSource'); return new TextEncoder().encode('zip bytes'); },
    async createSourceUpload(digest) { calls.push(`createSourceUpload ${digest}`); return { SourceUploadId: 'up-1', UploadUrl: 'https://upload.example/up-1' }; },
    async putUpload(url) { calls.push(`putUpload ${url}`); },
    async createDeployment(_a, _e, uploadId, description, tags) {
      calls.push(`createDeployment ${uploadId} ${description} ${JSON.stringify(tags)}`);
      const d = { DeploymentId: `new${deployments.length}`, Status: 'QUEUED', Description: description };
      deployments.push(d);
      return d;
    },
    async deleteDeployment(_a, _e, id) {
      calls.push(`deleteDeployment ${id}`);
      if (o.deleteFails) throw Object.assign(new Error('Internal error'), { name: 'InternalServerException' });
      const d = find(id);
      if (d) d.Status = 'CANCELLED';
    },
    async stackStatus() { return stackStatus; },
    async putVariables(_a, env, vars) { calls.push(`putVariables ${env} ${JSON.stringify(vars)}`); },
    async deleteVariables(_a, env, keys) { calls.push(`deleteVariables ${env} ${keys.join(',')}`); },
    log: (l) => logs.push(l),
  };
  return {
    api,
    calls,
    logs,
    get live() { return routes.map((r) => r.DeploymentId).join(','); },
    /** What Amplify does on its own: a rollback, a promotion, or auto-routing to a new deployment. */
    route(id: string) { routes = [{ DeploymentId: id, Weight: 100 }]; },
    setStatus(id: string, status: string) { find(id)!.Status = status; },
    setStackStatus(s: string) { stackStatus = s; },
  };
}

const create = (p: SiteDeployProps) => ({ RequestType: 'Create' as const, ResourceProperties: p });
const update = (p: SiteDeployProps, old: SiteDeployProps) => ({ RequestType: 'Update' as const, PhysicalResourceId: 'my-app/production', ResourceProperties: p, OldResourceProperties: old });
const deployed = (calls: string[]) => calls.some((c) => c.startsWith('createDeployment'));

describe('amplify site deploy: onEvent', () => {
  it('a stack for an environment the app does not have fails clearly, before any other call', async () => {
    const f = fakeApi({ exists: false });
    await assert.rejects(onEvent(create({ ...base, EnvironmentName: 'preview' }), f.api), /has no environment "preview".*deploy the production stack first/);
    assert.deepEqual(f.calls, ['getEnvironment preview']);
  });

  it('first deploy uploads the source and starts a deployment marked with the stack and key', async () => {
    const f = fakeApi();
    const r = await onEvent(create(base), f.api);
    assert.equal(r.PhysicalResourceId, 'my-app/production');
    assert.equal(r.Data?.Action, 'deploy');
    const call = f.calls.find((c) => c.startsWith('createDeployment'))!;
    assert.ok(call.includes(ours(base)), call);
    assert.ok(call.includes('"cdk-blocks:stack":"my-app-abc123-prod"'), call);
    assert.ok(f.calls.includes('putUpload https://upload.example/up-1'));
  });

  it('a new source replaces the deployment this stack made last', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update(propsB, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
    assert.equal(r.Data?.Warning, '');
    assert.equal(r.PhysicalResourceId, 'my-app/production', 'the physical ID never changes on Update');
  });

  it('a changed variable alone redeploys the site (Amplify bakes variables into the build)', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update({ ...base, Variables: '{"BLOCKS_API_URL":"https://other"}' }, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
  });

  it('refuses to replace a deployment made outside the stack (CLI, Git push, console), and changes nothing', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'git1', Status: 'SUCCEEDED', Description: 'SOURCE_GIT' },
      ],
      live: 'git1',
    });
    await assert.rejects(onEvent(update(propsB, base), f.api), /git1 is live, and it was not made by this stack.*The site was not changed/s);
    assert.ok(!deployed(f.calls));
    assert.ok(!f.calls.some((c) => c.startsWith('routeAlias')));
    assert.equal(f.live, 'git1');
  });

  it("after a rollback in Amplify, the next stack deploy does not push the bad version back", async () => {
    // d-bad was this stack's last deploy (source B). The customer rolled back in
    // Amplify to d-good (source A, also this stack's, made earlier). Their next
    // `npm run deploy` still has source B checked out.
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd-good', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'd-bad', Status: 'SUCCEEDED', Description: ours(propsB) },
      ],
      live: 'd-good',
    });
    // Source B is unchanged, so CloudFormation doesn't even call Update for a
    // backend-only change. If the site source changed too (to C), the handler stops:
    const propsC = { ...base, SourceHash: 'hash-c' };
    await assert.rejects(onEvent(update(propsC, propsB), f.api), /d-good is live, but it is not the one this stack deployed last.*rolled back in Amplify/s);
    assert.ok(!deployed(f.calls));
    assert.equal(f.live, 'd-good');
  });

  it("with onExternalDeployment 'deploy', replaces it and records a warning", async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'cli1', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }], live: 'cli1' });
    const r = await onEvent(update({ ...propsB, OnExternalDeployment: 'deploy' }, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
    assert.match(r.Data?.Warning ?? '', /cli1 is live.*replaced/s);
    assert.ok(f.logs.some((l) => l.startsWith('WARNING')));
  });

  it('a CloudFormation rollback (back to a source this stack deployed) moves traffic back instead of rebuilding', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'd2', Status: 'SUCCEEDED', Description: ours(propsB) },
      ],
      live: 'd2',
    });
    // Rollback: CloudFormation calls Update with the OLD props as the new ones.
    f.setStackStatus('UPDATE_ROLLBACK_IN_PROGRESS');
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'promote');
    assert.equal(r.Data?.DeploymentId, 'd1');
    await isComplete({ RequestType: 'Update', ResourceProperties: base, Data: r.Data }, f.api);
    assert.ok(f.calls.includes('routeAlias production d1'));
    assert.ok(!deployed(f.calls) && !f.calls.includes('getSource'));
  });

  it('a CloudFormation rollback succeeds without undoing a deployment made outside the stack', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'cli1', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' },
      ],
      live: 'cli1',
      stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS',
    });
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'none');
    assert.match(r.Data?.Warning ?? '', /cli1 is live.*left the site as it is/s);
    assert.equal(f.live, 'cli1');
    assert.ok(!f.calls.some((c) => c.startsWith('routeAlias')));
  });

  it('the rollback after a refused deploy keeps the Amplify rollback live', async () => {
    // d-good (r1) rolled back to in Amplify; the stack's
    // last deploy was d-bad (r2); a deploy of r3 was refused, and CloudFormation's
    // rollback (Update back to r2's properties) must not move traffic to d-bad.
    const r1 = base;
    const r2 = propsB;
    const r3 = { ...base, SourceHash: 'hash-c' };
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd-good', Status: 'SUCCEEDED', Description: ours(r1) },
        { DeploymentId: 'd-bad', Status: 'SUCCEEDED', Description: ours(r2) },
      ],
      live: 'd-good',
    });
    await assert.rejects(onEvent(update(r3, r2), f.api));
    f.setStackStatus('UPDATE_ROLLBACK_IN_PROGRESS');
    const rollback = await onEvent(update(r2, r3), f.api);
    assert.equal(rollback.Data?.Action, 'none');
    assert.equal(f.live, 'd-good');
  });

  it("with 'deploy', a rollback moves traffic back to this stack's deployment and warns", async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'cli1', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' },
      ],
      live: 'cli1',
      stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS',
    });
    const r = await onEvent(update({ ...base, OnExternalDeployment: 'deploy' }, propsB), f.api);
    assert.equal(r.Data?.Action, 'promote');
    assert.match(r.Data?.Warning ?? '', /cli1 is live.*earlier deployment d1/s);
  });

  it('does nothing when the target is already live', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'none');
    assert.ok(!deployed(f.calls) && !f.calls.some((c) => c.startsWith('routeAlias')));
  });

  it('Delete touches nothing: deployments go with the app', async () => {
    const f = fakeApi();
    const r = await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'my-app/production', ResourceProperties: base }, f.api);
    assert.equal(r.PhysicalResourceId, 'my-app/production');
    assert.deepEqual(f.calls, []);
  });

  for (const policy of ['fail', 'deploy'] as const) {
    it(`a retried Create whose deployment is already live does nothing (${policy})`, async () => {
      const p = { ...base, OnExternalDeployment: policy };
      const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(p) }], live: 'd1' });
      const r = await onEvent(create(p), f.api);
      assert.equal(r.Data?.Action, 'none');
      assert.equal(r.Data?.DeploymentId, 'd1');
      assert.ok(!deployed(f.calls) && !f.calls.some((c) => c.startsWith('routeAlias')));
    });
  }

  it('a retry follows the deployment it already started, rather than starting another', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'd2', Status: 'IN_PROGRESS', Description: ours(propsB) },
      ],
      live: 'd1',
    });
    const r = await onEvent(update(propsB, base), f.api);
    assert.equal(r.Data?.DeploymentId, 'd2');
    assert.ok(!deployed(f.calls));
  });

  it('never promotes a failed deployment of the same source: it rebuilds', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'dx', Status: 'FAILED', Description: ours(propsB) },
      ],
      live: 'd1',
    });
    const r = await onEvent(update(propsB, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
    assert.ok(deployed(f.calls));
    assert.ok(!f.calls.includes('routeAlias production dx'));
  });

  it('refuses while a deployment made outside the stack is still building', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'cli2', Status: 'IN_PROGRESS', Description: 'SOURCE_CLI' },
      ],
      live: 'd1',
    });
    await assert.rejects(onEvent(update(propsB, base), f.api), /cli2 is in progress and was not made by this stack/);
    assert.ok(!deployed(f.calls));
  });

  it('a split alias (gradual rollout) with a deployment made outside the stack is refused, whatever the weights', async () => {
    for (const live of [
      [{ DeploymentId: 'd1', Weight: 90 }, { DeploymentId: 'cli1', Weight: 10 }],
      [{ DeploymentId: 'd1', Weight: 10 }, { DeploymentId: 'cli1', Weight: 90 }],
    ]) {
      const f = fakeApi({
        deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'cli1', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }],
        live,
      });
      await assert.rejects(onEvent(update(propsB, base), f.api), /Traffic is split between deployments d1, cli1/);
      assert.ok(!deployed(f.calls));
    }
  });

  it("a split alias between this stack's own deployments is not an external change", async () => {
    const f = fakeApi({
      deployments: [{ DeploymentId: 'd0', Status: 'SUCCEEDED', Description: ours({ ...base, SourceHash: 'hash-0' }) }, { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }],
      live: [{ DeploymentId: 'd0', Weight: 90 }, { DeploymentId: 'd1', Weight: 10 }],
    });
    const r = await onEvent(update(propsB, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
  });

  it('reads the live deployment directly, even when the list does not reach it', async () => {
    const f = fakeApi({ deployments: [], hidden: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update(propsB, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
  });

  it('a forward update back to a source built earlier is refused while something external is live', async () => {
    const f = fakeApi({
      deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'cli1', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }],
      live: 'cli1',
    });
    await assert.rejects(onEvent(update(base, propsB), f.api), /cli1 is live/);
    assert.equal(f.live, 'cli1');
  });

  it('a CloudFormation rollback whose earlier deployment is gone leaves the site and does not fail or build', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd2', Status: 'SUCCEEDED', Description: ours(propsB) }], live: 'd2', stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS' });
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'none');
    assert.match(r.Data?.Warning ?? '', /earlier deployment for this source is gone/);
    assert.ok(!deployed(f.calls) && !f.calls.some((c) => c.startsWith('routeAlias')));
  });

  it('a stack name too long for the description is hashed, so the key is never cut', () => {
    const long = 'x'.repeat(300);
    const m1 = marker(long, 'aaaaaaaaaaaaaaaa');
    const m2 = marker(long, 'bbbbbbbbbbbbbbbb');
    assert.ok(m1.length <= 256 && m2.length <= 256);
    assert.notEqual(m1, m2);
    assert.ok(m1.endsWith('aaaaaaaaaaaaaaaa'));
  });
});

describe('amplify site deploy: isComplete', () => {
  const ev = (data: Record<string, string>) => ({ RequestType: 'Create' as const, ResourceProperties: base, Data: data });

  it('waits while the deployment builds, then returns the environment URL', async () => {
    const f = fakeApi({ status: ['IN_PROGRESS', 'SUCCEEDED'] });
    assert.equal((await isComplete(ev({ DeploymentId: 'new0', Action: 'deploy', Warning: '' }), f.api)).IsComplete, false);
    const done = await isComplete(ev({ DeploymentId: 'new0', Action: 'deploy', Warning: '' }), f.api);
    assert.equal(done.IsComplete, true);
    assert.equal(done.Data?.Url, 'https://my-app.amplify.app');
    assert.equal(done.Data?.DeploymentUrl, 'https://new0--my-app.amplify.app');
  });

  it('fails the stack deploy with the build failure, and says the old site still serves', async () => {
    const f = fakeApi({ status: ['FAILED'] });
    await assert.rejects(isComplete(ev({ DeploymentId: 'new0' }), f.api), /new0 FAILED \(BUILD_FAILED\): npm run build failed.*still serves the previous deployment/s);
  });
});

describe('amplify site deploy: deployments that change while a deploy runs', () => {
  const poll = (p: SiteDeployProps, data: Record<string, string>, type: 'Create' | 'Update' = 'Update') => ({ RequestType: type, ResourceProperties: p, Data: data });

  it('a rollback in Amplify during the build is kept: the deploy cancels its build and fails', async () => {
    const f = fakeApi({
      deployments: [{ DeploymentId: 'd0', Status: 'SUCCEEDED', Description: ours({ ...base, SourceHash: 'hash-0' }) }, { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }],
      live: 'd1',
    });
    const r = await onEvent(update(propsB, base), f.api);
    const ours1 = r.Data!.DeploymentId;
    f.setStatus(ours1, 'IN_PROGRESS');
    assert.equal((await isComplete(poll(propsB, r.Data!), f.api)).IsComplete, false);
    f.route('d0'); // the customer rolls back in Amplify while ours builds
    await assert.rejects(isComplete(poll(propsB, r.Data!), f.api), /d0 went live outside the stack while this stack's deployment new2 was building.*new2 was cancelled/s);
    assert.ok(f.calls.includes(`deleteDeployment ${ours1}`), 'ours is cancelled, so it never goes live');
    assert.equal(f.live, 'd0');
  });

  it('a finished build that is not live yet is promoted only if nothing changed meanwhile', async () => {
    const deps = () => [{ DeploymentId: 'd0', Status: 'SUCCEEDED', Description: ours({ ...base, SourceHash: 'hash-0' }) }, { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }];
    // Nothing changed: the finished build is promoted.
    const ok = fakeApi({ deployments: deps(), live: 'd1' });
    const r1 = await onEvent(update(propsB, base), ok.api);
    ok.setStatus(r1.Data!.DeploymentId, 'SUCCEEDED'); // built, not yet promoted
    assert.equal((await isComplete(poll(propsB, r1.Data!), ok.api)).IsComplete, true);
    assert.equal(ok.live, r1.Data!.DeploymentId);
    // Rolled back in Amplify during the build: the rollback stays, the deploy fails.
    const rb = fakeApi({ deployments: deps(), live: 'd1' });
    const r2 = await onEvent(update(propsB, base), rb.api);
    rb.route('d0');
    rb.setStatus(r2.Data!.DeploymentId, 'SUCCEEDED');
    await assert.rejects(isComplete(poll(propsB, r2.Data!), rb.api), /d0 went live outside the stack/);
    assert.equal(rb.live, 'd0');
    assert.ok(!rb.calls.includes(`routeAlias production ${r2.Data!.DeploymentId}`));
  });

  it('a routing conflict (Amplify promoting at the same moment) is retried on the next poll, not a failure', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update(propsB, base), f.api);
    f.setStatus(r.Data!.DeploymentId, 'SUCCEEDED');
    const route = f.api.routeAlias;
    f.api.routeAlias = async () => { throw Object.assign(new Error('Alias routing was concurrently modified'), { name: 'ConflictException' }); };
    assert.equal((await isComplete(poll(propsB, r.Data!), f.api)).IsComplete, false);
    f.api.routeAlias = route;
    assert.equal((await isComplete(poll(propsB, r.Data!), f.api)).IsComplete, true);
    assert.equal(f.live, r.Data!.DeploymentId);
  });

  it("with 'deploy', a deployment made outside the stack that was building at the start is waited for, then replaced", async () => {
    const p = { ...propsB, OnExternalDeployment: 'deploy' as const };
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'cli2', Status: 'IN_PROGRESS', Description: 'SOURCE_CLI' }], live: 'd1' });
    const r = await onEvent(update(p, base), f.api);
    assert.equal(r.Data?.WaitFor, 'cli2');
    assert.ok(!f.calls.includes('deleteDeployment cli2'), "someone else's build is never cancelled");
    f.setStatus(r.Data!.DeploymentId, 'SUCCEEDED');
    assert.equal((await isComplete(poll(p, r.Data!), f.api)).IsComplete, false, 'cli2 still building');
    f.setStatus('cli2', 'SUCCEEDED');
    f.route('cli2');
    assert.equal((await isComplete(poll(p, r.Data!), f.api)).IsComplete, true);
    assert.equal(f.live, r.Data!.DeploymentId);
  });

  it('a deployment made outside the stack that goes live after ours is kept, and the deploy fails', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update(propsB, base), f.api);
    f.setStatus(r.Data!.DeploymentId, 'SUCCEEDED');
    f.route('cli9');
    await assert.rejects(isComplete(poll(propsB, r.Data!), f.api), /cli9 went live outside the stack/);
    assert.equal(f.live, 'cli9');
  });

  it("with 'deploy', ours ends live even when something else went live meanwhile", async () => {
    const p = { ...propsB, OnExternalDeployment: 'deploy' as const };
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }], live: 'd1' });
    const r = await onEvent(update(p, base), f.api);
    f.setStatus(r.Data!.DeploymentId, 'SUCCEEDED');
    f.route('cli9');
    const done = await isComplete(poll(p, r.Data!), f.api);
    assert.equal(done.IsComplete, true);
    assert.equal(f.live, r.Data!.DeploymentId);
  });

  it('a CloudFormation rollback cancels the abandoned forward deployment, so it never goes live', async () => {
    // A sibling resource failed while this stack's d2 was still building.
    const f = fakeApi({
      deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'd2', Status: 'IN_PROGRESS', Description: ours(propsB) }],
      live: 'd1',
      stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS',
    });
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'none', 'd1 is already live once d2 is cancelled');
    assert.ok(f.calls.includes('deleteDeployment d2'));
    const done = await isComplete(poll(base, r.Data!), f.api);
    assert.equal(done.IsComplete, true);
    assert.equal(f.live, 'd1', 'the rolled-back build does not stay live');
  });

  it('fails rather than turn the Origin check off when Amplify gives no https URL', async () => {
    for (const url of ['', 'http://my-app.amplify.app']) {
      const f = fakeApi({ deployments: [{ DeploymentId: 'new0', Status: 'SUCCEEDED' }], live: 'new0', url });
      await assert.rejects(isComplete(poll(base, { DeploymentId: 'new0', Action: 'deploy' }, 'Create'), f.api), /no https URL/);
    }
  });
});

describe('amplify site deploy: rollbacks, abandoned builds and Git triggers', () => {
  const poll = (p: SiteDeployProps, data: Record<string, string>) => ({ RequestType: 'Update' as const, ResourceProperties: p, Data: data });

  it('a rollback that keeps an external deployment live never lets the abandoned forward build go live', async () => {
    // dB (this stack's forward build) is running; X is made live in Amplify; a sibling fails; the cancel doesn't take.
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'dB', Status: 'IN_PROGRESS', Description: ours(propsB) },
        { DeploymentId: 'X', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' },
      ],
      live: 'X',
      stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS',
      deleteFails: true,
    });
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'none');
    assert.equal((await isComplete(poll(base, r.Data!), f.api)).IsComplete, false, 'waits for dB');
    f.setStatus('dB', 'SUCCEEDED');
    f.route('dB'); // Amplify promotes it when it finishes
    const done = await isComplete(poll(base, r.Data!), f.api);
    assert.equal(done.IsComplete, true);
    assert.equal(f.live, 'X', "the customer's deployment is live again");
    assert.equal(done.Data?.DeploymentId, 'X');
  });

  it("this stack's own abandoned deployment going live is not a change made outside the stack", async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'dOld', Status: 'IN_PROGRESS', Description: ours({ ...base, SourceHash: 'hash-old' }) },
      ],
      live: 'dA',
      deleteFails: true,
    });
    const r = await onEvent(update(propsB, base), f.api);
    const c = r.Data!.DeploymentId;
    f.setStatus('dOld', 'SUCCEEDED');
    f.route('dOld');
    f.setStatus(c, 'IN_PROGRESS');
    assert.equal((await isComplete(poll(propsB, r.Data!), f.api)).IsComplete, false, 'keeps building, no refusal');
    f.setStatus(c, 'SUCCEEDED');
    const done = await isComplete(poll(propsB, r.Data!), f.api);
    assert.equal(done.IsComplete, true);
    assert.equal(f.live, c, "the stack's new build ends live, not the stale one");
  });

  it('a change made in Amplify and undone before our build finishes is not a refusal', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }], live: 'dA' });
    const r = await onEvent(update(propsB, base), f.api);
    const c = r.Data!.DeploymentId;
    f.setStatus(c, 'IN_PROGRESS');
    f.route('dA'); // X then back to A: by the next poll, A is live
    assert.equal((await isComplete(poll(propsB, r.Data!), f.api)).IsComplete, false);
    f.setStatus(c, 'SUCCEEDED');
    assert.equal((await isComplete(poll(propsB, r.Data!), f.api)).IsComplete, true);
    assert.equal(f.live, c);
  });

  it('ours finished but not yet promoted while X is live: ours is deleted so Amplify never promotes it over X', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }], live: 'dA' });
    const r = await onEvent(update(propsB, base), f.api);
    const c = r.Data!.DeploymentId;
    f.setStatus(c, 'SUCCEEDED');
    f.route('X');
    await assert.rejects(isComplete(poll(propsB, r.Data!), f.api), /X went live outside the stack/);
    assert.ok(f.calls.includes(`deleteDeployment ${c}`));
    assert.equal(f.live, 'X');
  });

  it('a rollback never fails on a missing URL, a missing environment, a routing error or a pruned deployment', async () => {
    // Missing URL: falls back to the URL read at the start (never empty).
    const u = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'dB', Status: 'SUCCEEDED', Description: ours(propsB) }], live: 'dB', stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS', url: '' });
    const r = await onEvent(update(base, propsB), u.api);
    assert.ok(!u.calls.some((x) => x.startsWith('routeAlias')), 'onEvent leaves the routing to isComplete in a rollback');
    const done = await isComplete(poll(base, { ...r.Data!, UrlAtStart: 'https://my-app.amplify.app' }), u.api);
    assert.equal(done.Data?.Url, 'https://my-app.amplify.app');
    assert.match(done.Data?.Warning ?? '', /no https URL/);
    assert.equal(u.live, 'dA');
    // Missing environment.
    const e = fakeApi({ exists: false, stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS' });
    const re = await onEvent(update(base, propsB), e.api);
    assert.equal(re.Data?.Action, 'none');
    // Routing error.
    const x = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'dB', Status: 'SUCCEEDED', Description: ours(propsB) }], live: 'dB', stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS' });
    const rx = await onEvent(update(base, propsB), x.api);
    x.api.routeAlias = async () => { throw Object.assign(new Error('boom'), { name: 'InternalServerException' }); };
    const dx = await isComplete(poll(base, rx.Data!), x.api);
    assert.equal(dx.IsComplete, true);
    assert.match(dx.Data?.Warning ?? '', /could not route.*boom/);
    // A waited-for deployment that Amplify pruned meanwhile counts as finished.
    const g = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'dB', Status: 'IN_PROGRESS', Description: ours(propsB) }], live: 'dA', stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS', deleteFails: true });
    const rg = await onEvent(update(base, propsB), g.api);
    g.setStatus('dB', 'GONE');
    assert.equal((await isComplete(poll(base, rg.Data!), g.api)).IsComplete, true);
  });

  it('a forward deploy still fails on a missing URL', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'new0', Status: 'SUCCEEDED' }], live: 'new0', url: '' });
    await assert.rejects(isComplete(poll(base, { DeploymentId: 'new0', Action: 'deploy' }), f.api), /no https URL/);
  });

  it('Git triggers turned back on outside the stack are a warning, unless Git deploys are allowed', async () => {
    const on = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }], live: 'dA', gitTriggers: ['PUSH'] });
    const r = await onEvent(update(propsB, base), on.api);
    assert.match(r.Data?.Warning ?? '', /Git deploy triggers \(PUSH\) are on for production.*env edit/s);
    const allowed = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }], live: 'dA', gitTriggers: ['PUSH'] });
    const ra = await onEvent(update({ ...propsB, AllowGitDeploys: 'true' }, base), allowed.api);
    assert.equal(ra.Data?.Warning, '');
  });

  it('a rollback never promotes a FAILED build, even when it is the only one with the target marker', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'dF', Status: 'FAILED', Description: ours(base) }, { DeploymentId: 'dB', Status: 'SUCCEEDED', Description: ours(propsB) }], live: 'dB', stackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS' });
    const r = await onEvent(update(base, propsB), f.api);
    assert.equal(r.Data?.Action, 'none');
    await isComplete(poll(base, r.Data!), f.api);
    assert.equal(f.live, 'dB');
  });

  it('a zero-weight route is not live', async () => {
    const f = fakeApi({
      deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }, { DeploymentId: 'cli', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }],
      live: [{ DeploymentId: 'dA', Weight: 100 }, { DeploymentId: 'cli', Weight: 0 }],
    });
    const r = await onEvent(update(propsB, base), f.api);
    assert.equal(r.Data?.Action, 'deploy');
  });
});

describe('amplify site deploy: promotion races, URL fallback and refusal messages', () => {
  const poll = (p: SiteDeployProps, data: Record<string, string>) => ({ RequestType: 'Update' as const, ResourceProperties: p, Data: data });
  const start = async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }], live: 'dA' });
    const r = await onEvent(update(propsB, base), f.api);
    return { f, r, c: r.Data!.DeploymentId };
  };

  it('if Amplify promotes ours right before the delete, the deploy routes back to theirs first, then removes ours', async () => {
    const { f, r, c } = await start();
    f.setStatus(c, 'SUCCEEDED');
    f.route('X');
    const list = f.api.listAliases;
    let n = 0;
    f.api.listAliases = async (a, e) => {
      n++;
      if (n === 2) f.route(c); // between the poll's read and the re-read
      return list(a, e);
    };
    await assert.rejects(isComplete(poll(propsB, r.Data!), f.api), /X went live outside the stack/);
    assert.equal(f.live, 'X');
    assert.ok(f.calls.indexOf('routeAlias production X') < f.calls.indexOf(`deleteDeployment ${c}`));
  });

  it('a failed delete still reports the change made outside the stack', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) }], live: 'dA', deleteFails: true });
    const r = await onEvent(update(propsB, base), f.api);
    f.setStatus(r.Data!.DeploymentId, 'IN_PROGRESS');
    f.route('X');
    await assert.rejects(isComplete(poll(propsB, r.Data!), f.api), /X went live outside the stack.*Removing new1 failed/s);
  });

  it('a rollback with no URL never reports an empty one: the URL read at the start, else a host per environment', async () => {
    const roll = (env: string, data: Record<string, string>) => {
      const p = { ...base, EnvironmentName: env };
      const f = fakeApi({ deployments: [{ DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(p) }], live: 'dA', url: '' });
      return isComplete(poll(p, { DeploymentId: '', Action: 'none', Rollback: 'true', LiveAtStart: 'dA', ...data }), f.api);
    };
    assert.equal((await roll('production', { UrlAtStart: 'https://seen.amplify.app' })).Data?.Url, 'https://seen.amplify.app');
    assert.equal((await roll('production', { UrlAtStart: '' })).Data?.Url, 'https://my-app.amplify.app');
    const preview = (await roll('preview', { UrlAtStart: '' })).Data?.Url ?? '';
    assert.match(preview, /^https:\/\/\S+/);
    assert.notEqual(preview, 'https://my-app.amplify.app', "preview never trusts production's host");
  });

  it("a rollback can't restore a split it didn't make, and says so", async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'dB', Status: 'SUCCEEDED', Description: ours(propsB) }], live: 'dB' });
    const done = await isComplete(poll(base, { DeploymentId: '', Action: 'none', Rollback: 'true', LiveAtStart: 'X,Y', Abandoned: 'dB' }), f.api);
    assert.match(done.Data?.Warning ?? '', /traffic was split before \(X, Y\)/);
  });

  it('a refused deploy says which abandoned build it cancelled', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'dA', Status: 'SUCCEEDED', Description: ours(base) },
        { DeploymentId: 'dOld', Status: 'IN_PROGRESS', Description: ours({ ...base, SourceHash: 'hash-old' }) },
        { DeploymentId: 'cli', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' },
      ],
      live: 'cli',
    });
    await assert.rejects(onEvent(update(propsB, base), f.api), /never-live deployment dOld was cancelled/);
  });
});

describe('amplify site deploy: cleanReason', () => {
  it('strips the build log colors and control characters that break CloudFormation events', () => {
    const raw = 'Build failed:\n\u001b[31m\u001b[1m⨯\u001b[22m\u001b[39m Module not found\t`does-not-exist`\r\n';
    const clean = cleanReason(raw);
    assert.equal(clean, 'Build failed: ⨯ Module not found `does-not-exist`');
    assert.ok([...clean].every((ch) => ch.charCodeAt(0) >= 0x20), 'no control characters left');
  });
});

describe('amplify site deploy: preview variables', () => {
  const preview: SiteDeployProps = {
    ...base,
    EnvironmentName: 'preview',
    ManageVariables: 'true',
    Variables: '{"BLOCKS_API_URL":"https://preview-api/cdk-blocks/api","OLD":"x"}',
  };
  const varCalls = (calls: string[]) => calls.filter((c) => /Variables/.test(c));

  it('a preview stack puts its variables on preview only, before the build', async () => {
    const f = fakeApi();
    await onEvent(create(preview), f.api);
    assert.deepEqual(varCalls(f.calls), ['putVariables preview {"BLOCKS_API_URL":"https://preview-api/cdk-blocks/api","OLD":"x"}']);
    const put = f.calls.findIndex((c) => c.startsWith('putVariables'));
    const deploy = f.calls.findIndex((c) => c.startsWith('createDeployment'));
    assert.ok(put < deploy, 'variables are set before the deployment starts');
  });

  it('an update deletes only the variables it declared before and no longer does', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(preview) }], live: 'd1' });
    const next = { ...preview, Variables: '{"BLOCKS_API_URL":"https://preview-api/cdk-blocks/api"}' };
    await onEvent({ ...update(next, preview), PhysicalResourceId: 'my-app/preview' }, f.api);
    assert.deepEqual(varCalls(f.calls), ['putVariables preview {"BLOCKS_API_URL":"https://preview-api/cdk-blocks/api"}', 'deleteVariables preview OLD']);
  });

  it('a refused deploy changes no variables', async () => {
    const f = fakeApi({ deployments: [{ DeploymentId: 'cli', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }], live: 'cli' });
    await assert.rejects(onEvent({ ...update({ ...preview, SourceHash: 'hash-b' }, preview), PhysicalResourceId: 'my-app/preview' }, f.api), /not made by this stack/);
    assert.deepEqual(varCalls(f.calls), []);
  });

  it('delete removes the variables it set, from preview only', async () => {
    const f = fakeApi();
    await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'my-app/preview', ResourceProperties: preview }, f.api);
    assert.deepEqual(f.calls, ['deleteVariables preview BLOCKS_API_URL,OLD']);
  });

  it('the production stack never calls the variables API (it declares its own in the template)', async () => {
    const f = fakeApi();
    await onEvent(create(base), f.api);
    await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'my-app/production', ResourceProperties: base }, f.api);
    assert.deepEqual(varCalls(f.calls), []);
  });
});

describe('amplify site deploy: existing app', () => {
  const existing: SiteDeployProps = { ...base, ManageVariables: 'true', ExistingApp: 'true' };
  const cliLive = { deployments: [{ DeploymentId: 'cli', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }], live: 'cli' };

  it('the first deploy takes over the site the app already serves, after setting its variables', async () => {
    const f = fakeApi(cliLive);
    const r = await onEvent(create(existing), f.api);
    assert.equal(r.Data?.Action, 'deploy');
    assert.ok(f.logs.some((l) => /Taking over the site .* cli is live/.test(l)), f.logs.join('\n'));
    const put = f.calls.findIndex((c) => c.startsWith('putVariables production'));
    const deploy = f.calls.findIndex((c) => c.startsWith('createDeployment'));
    assert.ok(put >= 0 && put < deploy, f.calls.join('\n'));
  });

  it('a later deploy follows the usual rules: a CLI deploy after the takeover is refused', async () => {
    const f = fakeApi({
      deployments: [
        { DeploymentId: 'd1', Status: 'SUCCEEDED', Description: ours(existing) },
        { DeploymentId: 'cli2', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' },
      ],
      live: 'cli2',
    });
    await assert.rejects(onEvent(update({ ...existing, SourceHash: 'hash-b' }, existing), f.api), /not made by this stack/);
    assert.ok(!deployed(f.calls));
  });

  it("the takeover still refuses a deployment that is running, and another stack's live one", async () => {
    const running = fakeApi({ deployments: [{ DeploymentId: 'cli', Status: 'SUCCEEDED', Description: 'SOURCE_CLI' }, { DeploymentId: 'git', Status: 'IN_PROGRESS', Description: 'SOURCE_GIT' }], live: 'cli' });
    await assert.rejects(onEvent(create(existing), running.api), /git is in progress/);
    const other = fakeApi({ deployments: [{ DeploymentId: 'o1', Status: 'SUCCEEDED', Description: marker('another-stack', 'k') }], live: 'o1' });
    await assert.rejects(onEvent(create(existing), other.api), /not made by this stack/);
  });

  it('without existingApp, a first deploy onto a live site is refused as before', async () => {
    const f = fakeApi(cliLive);
    await assert.rejects(onEvent(create(base), f.api), /not made by this stack/);
  });

  it('a missing app says to create it, check the Region, or drop existingApp', async () => {
    const f = fakeApi({ exists: false });
    await assert.rejects(onEvent(create(existing), f.api), /existingApp is set.*aws amplifygen3 create.*Region.*remove existingApp/);
  });

  it("reports the environment's role", async () => {
    const f = fakeApi({ roleArn: 'arn:aws:iam::111122223333:role/cli-role' });
    const r = await onEvent(create(existing), f.api);
    assert.equal(r.Data?.RoleArn, 'arn:aws:iam::111122223333:role/cli-role');
    f.setStatus(r.Data!.DeploymentId, 'SUCCEEDED');
    f.route(r.Data!.DeploymentId);
    const finished = await isComplete({ ...create(existing), Data: r.Data }, f.api);
    assert.equal(finished.IsComplete, true);
    assert.equal(finished.Data?.RoleArn, 'arn:aws:iam::111122223333:role/cli-role');
  });
});
