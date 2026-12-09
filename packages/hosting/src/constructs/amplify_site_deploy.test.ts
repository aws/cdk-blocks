// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { App, Duration, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AmplifySiteDeploy } from './amplify_site_deploy.js';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** A project tree with the site's files and everything that must stay out of the upload. */
function project(extra: Record<string, string> = {}): string {
  const root = tmp('amplify-site-');
  const files: Record<string, string> = {
    'package.json': '{}',
    'amplify.jsonc': '{"name":"my-app"}',
    'app/page.js': 'export default 1',
    'cdk-blocks/client.js': '// generated client the site imports',
    'credentials/index.ts': 'export {}', // app code in a directory named credentials
    // never uploaded:
    '.env': 'A=1',
    '.env.local': 'A=1',
    'app/.env.production': 'A=1',
    '.aws/credentials': 'k',
    '.aws/config': 'k',
    'infra/terraform.tfstate': 'k',
    'infra/terraform.tfstate.backup': 'k',
    'infra/.terraform/x': 'k',
    'android/release.jks': 'k',
    'app.keystore': 'k',
    '.pgpass': 'k',
    'gcp-service-account-prod.json': 'k',
    'config/credentials.json': 'k',
    'infra/terraform.tfvars': 'k',
    'infra/prod.auto.tfvars': 'k',
    'config/credentials': 'k',
    'deploy/credentials': 'k',
    'certs/server.pem': 'k',
    'certs/server.key': 'k',
    'certs/client.p12': 'k',
    'id_rsa': 'k',
    'id_ed25519.pub': 'k',
    '.npmrc': '//registry/:_authToken=x',
    '.netrc': 'k',
    '.git-credentials': 'k',
    '.secrets/k': 'k',
    'cdk-blocks/.secrets/a': 'k',
    '.dev.vars': 'k',
    '.cdk-blocks/local/data/users.json': '[]',
    '.cdk-blocks/config.json': '{}',
    '.cdk-blocks/deploy-history.jsonl': '{}',
    '.cdk-blocks-sandbox/x': '',
    'node_modules/x/index.js': '',
    'app/node_modules/y/index.js': '',
    '.git/HEAD': '',
    '.next/x': '',
    'cdk.out/x': '',
    '.bb-data/x': '',
    '.hosting/x': '',
    'npm-debug.log': '',
    ...extra,
  };
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  return root;
}

/** Synthesize a stack with the site deploy; returns the template and the staged source directory. */
function synth(root: string, props: { exclude?: string[]; timeout?: Duration } = {}) {
  const outdir = tmp('amplify-site-out-');
  const app = new App({ outdir });
  const stack = new Stack(app, 'S', { env: { account: '111122223333', region: 'us-east-2' } });
  new AmplifySiteDeploy(stack, 'Site', {
    appName: 'my-app',
    appArn: 'arn:aws:amplifygen3:us-east-2:111122223333:app/my-app',
    environmentName: 'production',
    sourceDir: root,
    ...props,
  });
  const t = Template.fromStack(stack);
  const cr = Object.values(t.findResources('Custom::AmplifySiteDeploy'))[0] as { Properties: { SourceHash: string } };
  const staged = join(outdir, `asset.${cr.Properties.SourceHash}`);
  return { t, staged, hash: cr.Properties.SourceHash };
}

function list(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? list(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

describe('AmplifySiteDeploy: what goes into the site upload', () => {
  it('uploads the site and leaves out credentials, local data and build output', () => {
    const { staged } = synth(project());
    assert.ok(existsSync(staged), staged);
    assert.deepEqual(list(staged).sort(), ['amplify.jsonc', 'app/page.js', 'cdk-blocks/client.js', 'credentials/index.ts', 'package.json']);
  });

  it('a user exclude can still drop a credentials/ code directory', () => {
    const { staged } = synth(project(), { exclude: ['credentials/'] });
    assert.ok(!list(staged).includes('credentials/index.ts'));
  });

  it("an exclude can't bring a credential back", () => {
    const { staged } = synth(project(), { exclude: ['!.env', '!*.pem', '!.npmrc'] });
    const files = list(staged);
    for (const f of ['.env', 'certs/server.pem', '.npmrc']) assert.ok(!files.includes(f), f);
  });

  it("files npm run deploy rewrites on every run don't change the source hash", () => {
    const root = project();
    const first = synth(root).hash;
    writeFileSync(join(root, '.cdk-blocks/deploy-history.jsonl'), '{}\n{"another":"run"}\n');
    assert.equal(synth(root).hash, first);
    writeFileSync(join(root, 'app/page.js'), 'export default 2');
    assert.notEqual(synth(root).hash, first, 'a site change does');
  });
});

describe('AmplifySiteDeploy: permissions and timeouts', () => {
  const statements = (t: Template, fnRole: RegExp) =>
    Object.entries(t.findResources('AWS::IAM::Policy'))
      .filter(([id]) => fnRole.test(id))
      .flatMap(([, r]) => (r as { Properties: { PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] } } }).Properties.PolicyDocument.Statement);
  const actions = (s: { Action: string | string[] }[]) => s.flatMap((x) => (Array.isArray(x.Action) ? x.Action : [x.Action]));

  it("the poller can't start deployments; cancelling and tags are scoped to deployments, never the app", () => {
    const { t } = synth(project());
    const poll = statements(t, /PollFn/);
    const fn = statements(t, /SiteFn(?!.*Poll)/);
    assert.ok(!actions(poll).includes('amplifygen3:CreateDeployment'));
    const scoped = (s: { Action: string | string[]; Resource: unknown }[], action: string) => s.filter((x) => actions([x]).includes(action)).flatMap((x) => x.Resource as string[]);
    const deps = 'arn:aws:amplifygen3:us-east-2:111122223333:app/my-app/environment/production/*';
    assert.deepEqual(scoped(poll, 'amplifygen3:DeleteDeployment'), [deps]);
    assert.deepEqual(scoped(fn, 'amplifygen3:DeleteDeployment'), [deps]);
    assert.deepEqual(scoped(poll, 'amplifygen3:TagResource'), []);
    // CreateDeployment's tags are authorized on the environment, as found live.
    assert.deepEqual(scoped(fn, 'amplifygen3:TagResource'), ['arn:aws:amplifygen3:us-east-2:111122223333:app/my-app/environment/production', deps]);
  });

  it('writes are scoped to the environment, never the app, so a preview stack cannot write to production', () => {
    const { t } = synth(project());
    const all = [...statements(t, /SiteFn/)];
    const writes = ['amplifygen3:CreateDeployment', 'amplifygen3:UpdateAliasRouting', 'amplifygen3:PutEnvironmentVariables', 'amplifygen3:DeleteEnvironmentVariables', 'amplifygen3:DeleteDeployment', 'amplifygen3:TagResource'];
    for (const st of all.filter((x) => actions([x]).some((a) => writes.includes(a)))) {
      for (const r of [st.Resource].flat()) assert.notEqual(r, 'arn:aws:amplifygen3:us-east-2:111122223333:app/my-app', JSON.stringify(st));
    }
  });

  it("the poller routes only on the environment, and variables can't be written without manageVariables", () => {
    const { t } = synth(project());
    const app = 'arn:aws:amplifygen3:us-east-2:111122223333:app/my-app';
    for (const st of statements(t, /PollFn/).filter((x) => actions([x]).includes('amplifygen3:UpdateAliasRouting'))) {
      assert.ok(![st.Resource].flat().includes(app), JSON.stringify(st));
    }
    const all = actions([...statements(t, /SiteFn/)]);
    assert.ok(!all.includes('amplifygen3:PutEnvironmentVariables') && !all.includes('amplifygen3:DeleteEnvironmentVariables'));
  });

  it('may read only its own stack, to tell a rollback from an update', () => {
    const { t } = synth(project());
    const s = statements(t, /SiteFn/).find((x) => actions([x]).includes('cloudformation:DescribeStacks'));
    assert.ok(s);
    assert.match(JSON.stringify(s.Resource), /AWS::StackId/);
  });

  it('caps the timeout inside CloudFormation\'s one-hour wait', () => {
    assert.throws(() => synth(project(), { timeout: Duration.minutes(90) }), /at most 55/);
    const { t } = synth(project(), { timeout: Duration.minutes(30) });
    t.hasResourceProperties('Custom::AmplifySiteDeploy', { ServiceTimeout: '2100' });
  });
});
