// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLATFORM_APP_DOMAIN, PLATFORM_CLI, PLATFORM_CLI_COMMAND, PLATFORM_CONFIG_FILES, PLATFORM_NAME, platformCommand as printed } from './hosting-platform.js';
/** A printed command for the test app's Region. */
const platformCommand = (args: string) => printed(args, 'us-east-2');
const CONFIG_FILE = PLATFORM_CONFIG_FILES[0];
const DOMAIN = PLATFORM_APP_DOMAIN;
/** `s` escaped for use inside a regular expression. */
const re = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting/cdk-blocks');
// Node strips types from .ts imports, so the shipped step-1 code is tested as-is.
const step = await import(pathToFileURL(join(TEMPLATE, 'scripts', 'platform-deploy.ts')).href);
const hashing = await import(pathToFileURL(join(TEMPLATE, 'backend-hash.mjs')).href);

const API = 'https://abc123.execute-api.us-east-2.amazonaws.com/prod/cdk-blocks/api';
const ALIAS = (env: string) => `arn:aws:${PLATFORM_CLI}:us-east-2:111111111111:app/notes/environment/${env}/alias/main`;

type Call = { args: string[]; env?: Record<string, string> };
type Reply = { code: number | null; stdout?: string; stderr?: string; missing?: boolean };

/** A fake CLI: replies by the first two args (e.g. "app get"), records every call. */
function fakeCli(replies: Record<string, Reply> = {}) {
  const calls: Call[] = [];
  const cli = (args: string[], opts: { env?: Record<string, string> } = {}) => {
    calls.push({ args, env: opts.env });
    const key = args[0] === 'help' ? 'help' : args.slice(0, 2).join(' ');
    const r = replies[key] ?? { code: 0, stdout: key === 'domain list' ? '{"domains":[],"defaultDomains":[]}' : '{}' };
    return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', missing: r.missing };
  };
  return { cli, calls };
}

function options(over: Record<string, unknown> = {}) {
  const stacks: any[] = [];
  const lines: string[] = [];
  return {
    stacks,
    lines,
    opts: {
      appName: 'notes',
      stackId: 'notes-abc123',
      platformEnv: 'production',
      backendHash: '0123456789abcdef',
      region: 'us-east-2',
      createApp: true,
      log: (l: string) => lines.push(l),
      createConfigPath: join(tmpdir(), 'never-written', 'platform-create.jsonc'),
      deployStack: async (p: unknown) => {
        stacks.push(p);
        return { 'notes-abc123-prod': { ApiUrl: API } };
      },
      ...over,
    },
  };
}

describe('step 1 arguments and names', () => {
  it('defaults to platform production and takes --platform-env', () => {
    assert.deepStrictEqual(step.parseDeployArgs([]), { platformEnv: 'production' });
    assert.deepStrictEqual(step.parseDeployArgs(['--platform-env', 'preview']), { platformEnv: 'preview' });
    assert.deepStrictEqual(step.parseDeployArgs(['--platform-env=staging']), { platformEnv: 'staging' });
    assert.throws(() => step.parseDeployArgs(['--platform-env']), /Missing value for --platform-env/);
    assert.throws(() => step.parseDeployArgs(['--platform-env', 'Pre_view']), /isn't a valid environment name/);
    assert.throws(() => step.parseDeployArgs(['--env', 'preview']), /Unknown option --env\. Usage: npm run deploy \[-- --platform-env <env>\]/);
  });

  it('production is the Blocks production stack; other envs get <stackId>-platform-<env>', () => {
    assert.strictEqual(step.platformStackName('notes-abc123', 'production'), 'notes-abc123-prod');
    assert.strictEqual(step.platformStackName('notes-abc123', 'preview'), 'notes-abc123-platform-preview');
    assert.strictEqual(step.deployCommand('production'), 'npm run deploy');
    assert.strictEqual(step.deployCommand('preview'), 'npm run deploy -- --platform-env preview');
  });

  it('index.cdk.ts names a non-production env stack the same way', () => {
    const cdk = readFileSync(join(TEMPLATE, 'index.cdk.ts'), 'utf-8');
    assert.match(cdk, /tryGetContext\('platformEnv'\)/);
    assert.match(cdk, /`\$\{getStackId\(projectRoot\)\}-platform-\$\{platformEnv\}`/);
    const deploy = readFileSync(join(TEMPLATE, 'scripts', 'deploy.ts'), 'utf-8');
    assert.match(deploy, /'--context', `platformEnv=\$\{platformEnv\}`/);
    assert.match(deploy, /'--context', 'sandboxMode=true'/);
  });

  it('reads ApiUrl from the CDK outputs file', () => {
    assert.strictEqual(step.apiUrlFromOutputs({ s: { ApiUrl: API, Other: 'x' } }), API);
    assert.strictEqual(step.apiUrlFromOutputs({ s: {} }), undefined);
    assert.strictEqual(step.apiUrlFromOutputs(undefined), undefined);
  });

  it('CORS takes the active custom domains routed to this env only', () => {
    const list = {
      domains: [
        { DomainName: 'notes.example.com', DomainStatus: 'ACTIVE', Routing: { alias: { AliasArn: ALIAS('production') } } },
        { DomainName: 'pending.example.com', DomainStatus: 'PENDING_VERIFICATION', Routing: { alias: { AliasArn: ALIAS('production') } } },
        { DomainName: 'preview.example.com', DomainStatus: 'ACTIVE', Routing: { alias: { AliasArn: ALIAS('preview') } } },
      ],
    };
    assert.deepStrictEqual(step.customDomainOrigins(list, 'production'), ['^https://notes\\.example\\.com$']);
    assert.deepStrictEqual(step.customDomainOrigins(list, 'preview'), ['^https://preview\\.example\\.com$']);
    assert.deepStrictEqual(step.customDomainOrigins({}, 'production'), []);
  });
});

describe('step 1 with the CLI mocked', () => {
  it('existing app: checks the CLI, app and env, deploys the stack, then sets the URL, the backend hash and the env', async () => {
    const { cli, calls } = fakeCli();
    const { opts, stacks, lines } = options({ cli });
    assert.strictEqual(await step.runPlatformDeploy(opts), API);
    const at = ['--app', 'notes', '--region', 'us-east-2'];
    assert.deepStrictEqual(calls.map((c) => c.args), [
      ['help'],
      ['app', 'get', ...at, '--output', 'json'],
      ['env', 'get', ...at, '--env', 'production', '--output', 'json'],
      ['domain', 'list', ...at, '--output', 'json'],
      ['var', 'list', ...at, '--env', 'production', '--output', 'json'],
      ['var', 'set', 'BLOCKS_API_URL', API, ...at, '--env', 'production', '--scope', 'ALL'],
      ['var', 'set', 'BLOCKS_BACKEND_HASH', hashing.deployedHash('0123456789abcdef', API, 'production'), ...at, '--env', 'production', '--scope', 'ALL'],
      ['var', 'set', 'BLOCKS_PLATFORM_ENV', 'production', ...at, '--env', 'production', '--scope', 'ALL'],
    ]);
    // No URL issued yet: no host and no public origin, never a guess from the app name.
    assert.deepStrictEqual(stacks, [{ platformEnv: 'production', stackName: 'notes-abc123-prod', extraCorsOrigins: [], publicOrigin: undefined, appHost: undefined }]);
    // A new app has no URL until its first site deploy, so step 1 has to run once more after it.
    assert.ok(lines.some((l) => /has not given this app a URL yet/.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => l.startsWith(`   ${platformCommand('deploy --env production')}`)), lines.join('\n'));
    assert.ok(lines.some((l) => /^ {3}npm run deploy +# gives that URL; until then the API refuses/.test(l)), lines.join('\n'));
  });

  it('no app yet: creates it (CI mode, before the stack deploy) with a throwaway config, then carries on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-create-'));
    const createConfigPath = join(dir, '.cdk-blocks-sandbox', 'platform-create.jsonc');
    const own = join(dir, CONFIG_FILE);
    writeFileSync(own, '// mine\n{ "name": "notes" }\n');
    const { cli: base, calls } = fakeCli({ 'app get': { code: 249, stderr: "App with name 'notes' not found" } });
    // Like the real CLI: `create` writes the file its --config names.
    const cli = (args: string[], o?: { env?: Record<string, string> }) => {
      if (args[0] === 'create') writeFileSync(args[args.indexOf('--config') + 1], '{}\n');
      return base(args, o);
    };
    const { opts, stacks } = options({ cli, createConfigPath });
    try {
      await step.runPlatformDeploy(opts);
      const create = calls.find((c) => c.args[0] === 'create');
      assert.deepStrictEqual(create, { args: ['create', '--name', 'notes', '--config', createConfigPath, '--region', 'us-east-2'], env: { CI: 'true' } });
      assert.strictEqual(readFileSync(own, 'utf-8'), '// mine\n{ "name": "notes" }\n', 'the app config is never written');
      assert.ok(!existsSync(createConfigPath), 'the throwaway config is deleted');
      assert.ok(calls.indexOf(create!) < calls.findIndex((c) => c.args[0] === 'var' && c.args[1] === 'set'));
      assert.strictEqual(stacks.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preview: its own stack, the variable on preview, custom domains into CORS', async () => {
    const domains = { domains: [{ DomainName: 'beta.example.com', DomainStatus: 'ACTIVE', Routing: { alias: { AliasArn: ALIAS('preview') } } }], defaultDomains: [{ DomainName: `notes.${DOMAIN}`, EnvironmentName: 'production', Url: `https://notes.${DOMAIN}` }] };
    const { cli, calls } = fakeCli({ 'domain list': { code: 0, stdout: JSON.stringify(domains) } });
    const { opts, stacks, lines } = options({ cli, platformEnv: 'preview' });
    await step.runPlatformDeploy(opts);
    assert.deepStrictEqual(stacks, [{ platformEnv: 'preview', stackName: 'notes-abc123-platform-preview', extraCorsOrigins: ['^https://beta\\.example\\.com$'], publicOrigin: 'https://beta.example.com', appHost: `notes.${DOMAIN}` }]);
    assert.deepStrictEqual(calls.at(-1)!.args.slice(-4), ['--env', 'preview', '--scope', 'ALL']);
    assert.ok(lines.some((l) => l.includes(platformCommand('deploy --env preview'))), lines.join('\n'));
  });

  const failures: [string, Record<string, Reply>, Record<string, unknown>, RegExp, RegExp][] = [
    ['CLI not available', { help: { code: null, missing: true, stderr: 'not found' } }, {},
      new RegExp(`The ${PLATFORM_NAME} CLI is not available \\(not found\\)`), new RegExp(`^Install or update to the latest AWS CLI v2, check it with \`${re(PLATFORM_CLI_COMMAND)} help\`, then run: npm run deploy$`)],
    ['app cannot be created', { 'app get': { code: 249, stderr: 'not found' }, 'create --name': { code: 1, stderr: 'Cannot exceed quota for RolesPerAccount' } }, {},
      new RegExp(`Could not create ${PLATFORM_NAME} app notes: Cannot exceed quota`), /^Fix the cause, then run: npm run deploy$/],
    ['credentials or other app get error', { 'app get': { code: 255, stderr: 'ExpiredToken' } }, {},
      new RegExp(`Could not read ${PLATFORM_NAME} app notes: ExpiredToken`), new RegExp(String.raw`^Check it with \`${re(platformCommand('app get --app notes'))}\`, then run: npm run deploy$`)],
    ['env missing', { 'env get': { code: 249, stderr: "Environment 'staging' not found" } }, { platformEnv: 'staging' },
      /has no environment "staging"/, new RegExp(String.raw`^Create it with \`${re(platformCommand('env create --name staging --app notes'))}\`.*Then run: npm run deploy -- --platform-env staging$`)],
    ['no app name', {}, { appName: undefined },
      new RegExp(`${re(CONFIG_FILE)} has no "name"`), new RegExp(String.raw`^Add "name" to ${re(CONFIG_FILE)}, then run: npm run deploy$`)],
  ];
  for (const [what, replies, over, message, next] of failures) {
    it(`fails before the stack deploy when: ${what}`, async () => {
      const { cli, calls } = fakeCli(replies);
      const { opts, stacks } = options({ cli, ...over });
      await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
        assert.ok(err instanceof step.StepError, String(err));
        assert.match(err.message, message);
        assert.match(err.next, next);
        return true;
      });
      assert.strictEqual(stacks.length, 0, 'no stack deploy');
      assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'), 'nothing set on platform');
    });
  }

  it('a failed stack deploy changes nothing on platform and says to rerun', async () => {
    const { cli, calls } = fakeCli();
    const { opts } = options({ cli, platformEnv: 'preview', deployStack: async () => { throw new Error('cdk deploy exited with 1\nmore'); } });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, new RegExp(String.raw`^The backend stack deploy failed \(cdk deploy exited with 1\)\. Nothing was changed on ${PLATFORM_NAME}\.$`));
      assert.strictEqual(err.next, 'Fix the error above, then run: npm run deploy -- --platform-env preview');
      return true;
    });
    assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
  });

  it('a failed var set prints the exact command to set it by hand', async () => {
    const { cli } = fakeCli({ 'var set': { code: 1, stderr: 'throttled' } });
    const { opts } = options({ cli });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, new RegExp(String.raw`The stack deployed, but setting BLOCKS_API_URL on ${PLATFORM_NAME} failed: throttled`));
      assert.strictEqual(err.next, 'Fix the cause, then run: npm run deploy (it sets every variable again)');
      return true;
    });
  });

  it('a stack without an ApiUrl output stops before var set', async () => {
    const { cli, calls } = fakeCli();
    const { opts } = options({ cli, deployStack: async () => ({ s: {} }) });
    await assert.rejects(step.runPlatformDeploy(opts), /Stack notes-abc123-prod has no ApiUrl output/);
    assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
  });

  for (const [what, reply] of [['fails', { code: 1, stderr: 'ThrottlingException' }], ['prints no JSON', { code: 0, stdout: 'oops' }]] as const) {
    it(`a domain list that ${what} stops before the stack deploy, so the live site keeps its origins`, async () => {
      const { cli, calls } = fakeCli({ 'domain list': reply });
      const { opts, stacks } = options({ cli });
      await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
        assert.match(err.message, /Could not read the URLs of .* app notes.*Nothing was deployed\./);
        assert.match(err.message, what === 'fails' ? /domain list failed: ThrottlingException/ : /printed no JSON/);
        assert.match(err.next, /domain list --app notes --region us-east-2`, then run: npm run deploy$/);
        return true;
      });
      assert.strictEqual(stacks.length, 0);
      assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
    });
  }

  it('a domain list with neither list stops before the stack deploy', async () => {
    const { cli, calls } = fakeCli({ 'domain list': { code: 0, stdout: '{"items":[],"defaults":[]}' } });
    const { opts, stacks } = options({ cli });
    await assert.rejects(step.runPlatformDeploy(opts), /printed neither "domains" nor "defaultDomains"\. Nothing was deployed\./);
    assert.strictEqual(stacks.length, 0);
    assert.ok(!calls.some((c) => c.args[0] === 'var'));
  });

  it("a new app's domain list, with only domains (the live shape), is a first deploy", async () => {
    // The CLI's output for an app whose site has not deployed yet.
    const { cli, calls } = fakeCli({ 'domain list': { code: 0, stdout: '{\n    "domains": []\n}\n' } });
    const { opts, stacks } = options({ cli });
    await step.runPlatformDeploy(opts);
    assert.strictEqual(stacks.length, 1);
    assert.strictEqual(stacks[0].appHost, undefined);
    assert.ok(calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
  });

  it('an active custom domain with an empty defaultDomains also stops; a pending one on a new app does not', async () => {
    const active = { domains: [{ DomainName: 'www.example.com', DomainStatus: 'ACTIVE', EnvironmentName: 'production' }], defaultDomains: [] };
    const a = fakeCli({ 'domain list': { code: 0, stdout: JSON.stringify(active) }, 'var list': { code: 1, stderr: 'boom' } });
    await assert.rejects(step.runPlatformDeploy(options({ cli: a.cli }).opts), /an active custom domain but no "defaultDomains"/);
    const pending = { domains: [{ DomainName: 'www.example.com', DomainStatus: 'PENDING_VERIFICATION', EnvironmentName: 'production' }] };
    const p = fakeCli({ 'domain list': { code: 0, stdout: JSON.stringify(pending) } });
    const { opts, stacks } = options({ cli: p.cli });
    await step.runPlatformDeploy(opts);
    assert.strictEqual(stacks.length, 1, 'a new app with a pending domain deploys');
  });

  it('only defaultDomains (no custom-domain list) is a readable shape', async () => {
    const host = `notes-a1b2c3.${DOMAIN}`;
    const { cli } = fakeCli({ 'domain list': { code: 0, stdout: JSON.stringify({ defaultDomains: [{ DomainName: host, EnvironmentName: 'production', Url: `https://${host}` }] }) } });
    const { opts, stacks } = options({ cli });
    await step.runPlatformDeploy(opts);
    assert.strictEqual(stacks[0].appHost, host);
  });

  it('an active custom domain without defaultDomains stops before the stack deploy', async () => {
    const list = { domains: [{ DomainName: 'www.example.com', DomainStatus: 'ACTIVE', EnvironmentName: 'production' }] };
    const vars = JSON.stringify({ Variables: [{ Key: 'BLOCKS_PUBLIC_ORIGIN', Value: 'https://www.example.com', Type: 'PLAINTEXT' }] });
    const { cli, calls } = fakeCli({ 'domain list': { code: 0, stdout: JSON.stringify(list) }, 'var list': { code: 0, stdout: vars } });
    const { opts, stacks } = options({ cli });
    await assert.rejects(step.runPlatformDeploy(opts), /an active custom domain but no "defaultDomains"\. Nothing was deployed\./);
    assert.strictEqual(stacks.length, 0);
    assert.ok(!calls.some((c) => c.args[0] === 'var'));
  });

  it('stores the app host, and refuses when it was set before but no app host comes back', async () => {
    const host = `notes-a1b2c3.${DOMAIN}`;
    const withHost = JSON.stringify({ domains: [], defaultDomains: [{ DomainName: host, EnvironmentName: 'production', Url: `https://${host}` }] });
    const first = fakeCli({ 'domain list': { code: 0, stdout: withHost } });
    await step.runPlatformDeploy(options({ cli: first.cli }).opts);
    assert.ok(first.calls.some((c) => c.args.slice(0, 4).join(' ') === `var set BLOCKS_PLATFORM_APP_HOST ${host}`));
    // A custom domain still answers, but the default URLs are gone.
    const vars = JSON.stringify({ Variables: [{ Key: 'BLOCKS_PLATFORM_APP_HOST', Value: host }, { Key: 'BLOCKS_PUBLIC_ORIGIN', Value: 'https://www.example.com' }] });
    const list = JSON.stringify({ domains: [{ DomainName: 'www.example.com', DomainStatus: 'PENDING_VERIFICATION', EnvironmentName: 'production' }], defaultDomains: [] });
    const second = fakeCli({ 'domain list': { code: 0, stdout: list }, 'var list': { code: 0, stdout: vars } });
    const { opts, stacks } = options({ cli: second.cli });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, new RegExp(`has BLOCKS_PLATFORM_APP_HOST=${re(host)} from an earlier deploy, but domain list returned no app host`));
      assert.match(err.next, /If you set BLOCKS_PLATFORM_APP_HOST yourself, or the site was never deployed, remove it with `[^`]* var unset BLOCKS_PLATFORM_APP_HOST --env production --app notes --region us-east-2`/);
      return true;
    });
    assert.strictEqual(stacks.length, 0);
  });

  it("a Region refusal from the CLI points at the Region, not at repeating the call", async () => {
    const { cli } = fakeCli({ 'app get': { code: 252, stderr: 'Amplify runs in us-east-2 only, so --region us-west-2 cannot be used.' } });
    const { opts } = options({ cli, region: 'us-west-2' });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, /runs in us-east-2 only/);
      assert.match(err.next, /^Set AWS_REGION to the Region the .* CLI accepts, and change "region" in both \.cdk-blocks\/config\.json and cdk\.json/);
      return true;
    });
    for (const yes of ['Amplify runs in us-east-2 only, so --region us-west-2 cannot be used.', 'You must specify a region.', 'Unsupported region: mars-1', 'not available in eu-north-1']) {
      assert.strictEqual(step.isRegionError(yes, 'notes'), true, yes);
    }
    for (const no of ['ExpiredToken', 'ThrottlingException: Rate exceeded', 'Could not connect to the endpoint URL', 'AccessDeniedException: not authorized on arn:aws:x:us-east-2:1:app/notes',
      'ValidationException: Unsupported region-specific endpoint override', 'region-tracker was not found']) {
      assert.strictEqual(step.isRegionError(no, 'notes'), false, no);
    }
    // The app's own name never reads as a Region problem.
    assert.strictEqual(step.isRegionError('AccessDeniedException: no access to app unknown region', 'unknown region'), false, 'an app name that is itself Region wording');
    assert.strictEqual(step.isRegionError("AccessDeniedException: User is not authorized to access app region-tracker", 'region-tracker'), false);
    const tracker = fakeCli({ 'app get': { code: 255, stderr: 'AccessDeniedException: User is not authorized to access app region-tracker' } });
    await assert.rejects(step.runPlatformDeploy(options({ cli: tracker.cli, appName: 'region-tracker' }).opts), (err: any) => /^Check it with/.test(err.next));
    const other = fakeCli({ 'app get': { code: 255, stderr: 'ExpiredToken' } });
    await assert.rejects(step.runPlatformDeploy(options({ cli: other.cli }).opts), (err: any) => /^Check it with/.test(err.next));
  });

  it('refuses when the environment had a public origin but domain list now returns no URL for it', async () => {
    const vars = JSON.stringify({ Variables: [{ Key: 'BLOCKS_PUBLIC_ORIGIN', Value: `https://notes-a1b2c3.${DOMAIN}`, Type: 'PLAINTEXT', Scope: 'ALL' }] });
    const { cli, calls } = fakeCli({ 'var list': { code: 0, stdout: vars } });
    const { opts, stacks } = options({ cli });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, new RegExp(`has BLOCKS_PUBLIC_ORIGIN=https://notes-a1b2c3\\.${re(DOMAIN)} from an earlier deploy, but domain list returned no URL for it\\. Nothing was deployed\\.`));
      return true;
    });
    assert.strictEqual(stacks.length, 0);
    assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
  });

  it('refuses when there is no URL and var list fails, since a live site may be hidden', async () => {
    const { cli, calls } = fakeCli({ 'var list': { code: 1, stderr: 'AccessDenied' } });
    const { opts, stacks } = options({ cli });
    await assert.rejects(step.runPlatformDeploy(opts), /has no URL in domain list, and its variables could not be read \(var list failed: AccessDenied\).*Nothing was deployed\./);
    assert.strictEqual(stacks.length, 0);
    assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
  });

  it('warns when the variable limit cannot be checked fully', async () => {
    const secret = JSON.stringify({ Variables: [{ Key: 'TOKEN', Type: 'SENSITIVE', Scope: 'ALL' }] });
    const host = `notes-a1b2c3.${DOMAIN}`;
    const withUrl = { 'domain list': { code: 0, stdout: JSON.stringify({ domains: [], defaultDomains: [{ DomainName: host, EnvironmentName: 'production', Url: `https://${host}` }] }) } };
    for (const reply of [{ code: 1, stderr: 'boom' }, { code: 0, stdout: '{"Other":[]}' }, { code: 0, stdout: secret }]) {
      const { cli } = fakeCli({ ...withUrl, 'var list': reply });
      const { opts, lines } = options({ cli });
      await step.runPlatformDeploy(opts);
      assert.ok(lines.some((l) => /Can't check the 4096-byte variable limit fully/.test(l)), JSON.stringify(reply));
    }
    // The CLI's output shape: Key, Value, Type, Scope.
    const live = JSON.stringify({ Variables: [{ Key: 'A', Value: 'b', Type: 'PLAINTEXT', Scope: 'ALL' }] });
    assert.strictEqual(step.envVarsUnmeasured(JSON.parse(live)), undefined);
  });

  it('deletes a throwaway config a stopped run left behind before create', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-leftover-'));
    const createConfigPath = join(dir, 'left', 'platform-create.jsonc');
    try {
      const seen: boolean[] = [];
      const { cli: base } = fakeCli({ 'app get': { code: 249, stderr: 'not found' } });
      const cli = (args: string[], o?: { env?: Record<string, string> }) => {
        if (args[0] === 'create') seen.push(existsSync(createConfigPath));
        return base(args, o);
      };
      mkdirSync(join(dir, 'left'));
      writeFileSync(createConfigPath, '{"stale":true}');
      await step.runPlatformDeploy(options({ cli, createConfigPath }).opts);
      assert.deepStrictEqual(seen, [false]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('step 1 runs a real CLI binary', () => {
  it('passes args and env through, reports exit codes, and detects a missing binary', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'platform-cli-'));
    try {
      const bin = join(tmp, `${PLATFORM_CLI}`);
      writeFileSync(bin, '#!/bin/sh\necho "$@ CI=$CI"\n[ "$1" = app ] && { echo "App not found" >&2; exit 249; }\nexit 0\n');
      chmodSync(bin, 0o755);
      const cli = step.spawnCli(tmp, bin);
      assert.deepStrictEqual(cli(['create', '--name', 'n'], { env: { CI: 'true' } }), { code: 0, stdout: 'create --name n CI=true\n', stderr: '', missing: false });
      const notFound = cli(['app', 'get']);
      assert.strictEqual(notFound.code, 249);
      assert.match(notFound.stderr, /App not found/);
      assert.strictEqual(step.spawnCli(tmp, join(tmp, 'nope'))(['--version']).missing, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('step 1: the app host and public origin, from the platform', () => {
  const custom = (env: string) => ({ DomainName: 'www.example.com', DomainStatus: 'ACTIVE', Routing: { alias: { AliasArn: ALIAS(env) } } });
  // The shape of the CLI's `domain list --output json` output.
  const defaults = (host: string, envs: Record<string, string>) =>
    Object.entries(envs).map(([env, label]) => ({ DomainName: `${label ? `${label}--` : ''}${host}`, EnvironmentName: env, Url: `https://${label ? `${label}--` : ''}${host}` }));

  it('reads each environment URL from domain list, suffixed app hosts included', () => {
    const host = `notes-a1b2c3.${DOMAIN}`;
    const list = { domains: [], defaultDomains: defaults(host, { preview: 'preview-ab12', production: '' }) };
    assert.strictEqual(step.appHostFromDomains(list), host);
    assert.strictEqual(step.envPublicOrigin({ platformEnv: 'preview', domainList: list }), `https://preview-ab12--${host}`);
    assert.strictEqual(step.envPublicOrigin({ platformEnv: 'production', domainList: list }), `https://${host}`);
    assert.strictEqual(step.envPublicOrigin({ platformEnv: 'production', domainList: { defaultDomains: defaults(host, { preview: 'preview-ab12' }) } }), undefined, 'no production URL issued yet: no guess');
    // An app name may contain `--`; a label never does, so the host starts after the first one.
    assert.strictEqual(step.appHostFromDomains({ defaultDomains: defaults(`my--app-x1y2z3.${DOMAIN}`, { preview: 'preview-ab12' }) }), `my--app-x1y2z3.${DOMAIN}`);
    // Before production's first deploy only preview is listed: the host is after its `--`.
    assert.strictEqual(step.appHostFromDomains({ defaultDomains: defaults(host, { preview: 'preview-ab12' }) }), host);
    assert.strictEqual(step.appHostFromDomains({ domains: [] }), undefined, 'a new app has no URL yet');
    assert.strictEqual(step.appHostFromDomains({ defaultDomains: [{ DomainName: 'evil.example', EnvironmentName: 'production' }] }), undefined, 'only hosts on the platform domain');
  });

  it('a custom domain wins over the default URL', () => {
    const list = { domains: [custom('production')], defaultDomains: defaults(`notes.${DOMAIN}`, { production: '' }) };
    assert.strictEqual(step.envPublicOrigin({ platformEnv: 'production', domainList: list }), 'https://www.example.com');
    assert.strictEqual(step.envPublicOrigin({ platformEnv: 'staging', domainList: list }), undefined);
    const byName = { domains: [{ DomainName: 'beta.example.com', DomainStatus: 'ACTIVE', EnvironmentName: 'preview' }] };
    assert.deepStrictEqual(step.customDomainNames(byName, 'preview'), ['beta.example.com'], 'EnvironmentName routes a custom domain too');
  });

  it('a deployed app: one next command, the site deploy', async () => {
    const list = JSON.stringify({ domains: [], defaultDomains: defaults(`notes-a1b2c3.${DOMAIN}`, { production: '' }) });
    const { cli } = fakeCli({ 'domain list': { code: 0, stdout: list } });
    const { opts, stacks, lines } = options({ cli });
    await step.runPlatformDeploy(opts);
    assert.strictEqual(stacks[0].appHost, `notes-a1b2c3.${DOMAIN}`);
    assert.strictEqual(lines.at(-1), `✅ Backend ready. Next, deploy the site: ${platformCommand('deploy --env production')}`);
  });

  it('a preview env passes its URL and the app host to the stack, and sets the URL on the platform', async () => {
    const host = `notes-a1b2c3.${DOMAIN}`;
    const list = JSON.stringify({ domains: [], defaultDomains: defaults(host, { preview: 'preview-ab12' }) });
    const { cli, calls } = fakeCli({ 'domain list': { code: 0, stdout: list } });
    const { opts, stacks } = options({ cli, platformEnv: 'preview' });
    await step.runPlatformDeploy(opts);
    assert.strictEqual(stacks[0].publicOrigin, `https://preview-ab12--${host}`);
    assert.strictEqual(stacks[0].appHost, host);
    assert.ok(calls.some((c) => c.args.join(' ').startsWith(`var set BLOCKS_PUBLIC_ORIGIN https://preview-ab12--${host}`)));
  });
});

describe('step 1: the variables fit the platform limit', () => {
  it('counts the other variables and refuses before setting any when the total is over 4 KB', async () => {
    const big = JSON.stringify({ Variables: [{ Name: 'OTHER', Value: 'x'.repeat(4000) }, { Name: 'BLOCKS_API_URL', Value: 'old' }] });
    const { cli, calls } = fakeCli({ 'var list': { code: 0, stdout: big } });
    const { opts } = options({ cli });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, /over the 4096-byte limit\. Nothing was set\./);
      return true;
    });
    assert.ok(!calls.some((c) => c.args[0] === 'var' && c.args[1] === 'set'));
    assert.ok(step.envVarsBytes({ Variables: [{ Name: 'BLOCKS_API_URL', Value: 'x'.repeat(5000) }] }, [['BLOCKS_API_URL', 'short']]) < 100, 'our own old values are replaced, not added');
  });
});

describe('the real CLI runner', () => {
  it('stops a call that hangs and reports it as a failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-cli-'));
    try {
      const bin = join(dir, 'hangs');
      writeFileSync(bin, '#!/bin/sh\nsleep 30\n');
      chmodSync(bin, 0o755);
      const started = Date.now();
      const r = step.spawnCli(dir, bin, 500)(['domain', 'list']);
      assert.ok(Date.now() - started < 10_000, 'returns long before the command would finish');
      assert.strictEqual(r.code, null);
      assert.match(r.stderr, /domain list timed out after 0.5s/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the command no stdin, so a prompt cannot wait for input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-cli-'));
    try {
      const bin = join(dir, 'reads');
      writeFileSync(bin, '#!/bin/sh\nread x && echo got || echo eof\n');
      chmodSync(bin, 0o755);
      assert.strictEqual(step.spawnCli(dir, bin, 5000)([]).stdout.trim(), 'eof');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('step 1 on Windows', () => {
  it('starts the CLI and npx through cmd.exe with each argument quoted, and refuses what cmd.exe would expand', () => {
    assert.deepStrictEqual(step.commandFor('amplify-cli', ['var', 'set', 'X', 'https://a.example/p?q=1&r=2'], 'darwin'),
      { command: 'amplify-cli', args: ['var', 'set', 'X', 'https://a.example/p?q=1&r=2'], shell: false });
    assert.deepStrictEqual(step.commandFor('npx', ['cdk', '--context', 'projectRoot=C:\\My Apps\\site'], 'win32'),
      { command: 'npx cdk --context "projectRoot=C:\\My Apps\\site"', args: [], shell: true });
    assert.strictEqual(step.commandFor('x', ['https://a.example/p?q=1&r=2'], 'win32').command, 'x "https://a.example/p?q=1&r=2"');
    for (const bad of ['%PATH%', 'a"b', 'a!b', 'a^b', 'a\nb']) assert.throws(() => step.commandFor('x', [bad], 'win32'), /safely/, bad);
    // A trailing backslash would escape the closing quote; it is doubled.
    assert.strictEqual(step.commandFor('x', ['C:\\My Dir\\', 'next'], 'win32').command, 'x "C:\\My Dir\\\\" next');
    // A refused argument is a failed call with a clear message, not a stack trace.
    const r = step.spawnCli('.', 'x', 1000, 'win32')(['app', 'get', '--app', 'a%b']);
    assert.strictEqual(r.code, null);
    assert.match(r.stderr, /Can't pass "a%b" to a Windows command safely/);
  });

  it('reports a CLI cmd.exe cannot find as missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-win-'));
    try {
      // A stand-in shell: spawnSync with shell runs /bin/sh here, so fake cmd.exe's message.
      const bin = join(dir, 'fakecmd');
      writeFileSync(bin, '#!/bin/sh\necho "\'x\' is not recognized as an internal or external command," >&2\nexit 1\n');
      chmodSync(bin, 0o755);
      assert.strictEqual(step.spawnCli(dir, bin, 5000, 'win32')(['--version']).missing, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('npm run deploy (deploy.ts)', () => {
  const src = readFileSync(join(TEMPLATE, 'scripts', 'deploy.ts'), 'utf-8');
  it('pins the stack region before any AWS call, and reports a region problem as a step error', () => {
    const pin = src.indexOf('pinStackRegion(projectRoot)');
    assert.ok(pin > 0 && pin < src.indexOf('await runPlatformDeploy('), 'pinStackRegion runs before step 1');
    assert.match(src, /catch \(err\) \{\n\s+throw new StepError\(\(err as Error\)\.message/);
  });
  it('starts npx the Windows-safe way', () => {
    assert.match(src, /const c = commandFor\('npx', args\);/);
    assert.match(src, /shell: c\.shell,/);
  });
});

const regions = await import(pathToFileURL(join(TEMPLATE, 'stack-region.ts')).href);
const awsRegion = await import(pathToFileURL(join(TEMPLATE, 'aws-region.mjs')).href);
describe('the AWS CLI Region', () => {
  it('is AWS_REGION, then AWS_DEFAULT_REGION, then the profile, and refuses what is not a Region code', () => {
    const profile = () => 'eu-west-2';
    assert.deepStrictEqual(awsRegion.resolveAwsRegion({ env: { AWS_REGION: 'us-west-2', AWS_DEFAULT_REGION: 'ap-south-1' }, fromProfile: profile }), { region: 'us-west-2', source: 'AWS_REGION' });
    assert.deepStrictEqual(awsRegion.resolveAwsRegion({ env: { AWS_DEFAULT_REGION: 'ap-south-1' }, fromProfile: profile }), { region: 'ap-south-1', source: 'AWS_DEFAULT_REGION' });
    assert.deepStrictEqual(awsRegion.resolveAwsRegion({ env: { AWS_PROFILE: 'dev' }, fromProfile: profile }), { region: 'eu-west-2', source: 'AWS CLI profile dev' });
    assert.strictEqual(awsRegion.resolveAwsRegion({ env: {}, fromProfile: () => undefined }), undefined);
    assert.throws(() => awsRegion.resolveAwsRegion({ env: { AWS_REGION: 'Ohio' } }), /not an AWS Region code/);
  });
  it('reads the profile with `aws configure get region`, and is undefined without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aws-region-'));
    try {
      const config = join(dir, 'config');
      writeFileSync(config, '[default]\nregion = eu-north-1\n[profile dev]\nregion = ap-northeast-1\n');
      const env: NodeJS.ProcessEnv = { ...process.env, AWS_CONFIG_FILE: config, AWS_SHARED_CREDENTIALS_FILE: join(dir, 'none') };
      delete env.AWS_PROFILE;
      const hasAws = awsRegion.profileRegion({ ...env, AWS_CONFIG_FILE: config }) !== undefined;
      if (hasAws) {
        assert.strictEqual(awsRegion.profileRegion(env), 'eu-north-1');
        assert.strictEqual(awsRegion.profileRegion({ ...env, AWS_PROFILE: 'dev' }), 'ap-northeast-1');
      }
      assert.strictEqual(awsRegion.profileRegion({ ...env, AWS_CONFIG_FILE: join(dir, 'missing') }), undefined);
      assert.strictEqual(awsRegion.profileRegion({ ...env, PATH: dir }), undefined, 'no aws on PATH');
      if (hasAws) assert.throws(() => awsRegion.profileRegion({ ...env, AWS_PROFILE: 'no-such-profile' }), /aws configure get region` failed: .*no-such-profile/, 'names the real cause');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
describe('the stack region', () => {
  function app(cdkJson: object | undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'stack-region-'));
    mkdirSync(join(dir, '.cdk-blocks'));
    writeFileSync(join(dir, '.cdk-blocks', 'config.json'), JSON.stringify({ stackId: 'x', region: 'us-east-2' }));
    if (cdkJson) writeFileSync(join(dir, 'cdk.json'), JSON.stringify(cdkJson));
    return dir;
  }
  it('pins the process to the recorded region when cdk.json agrees', () => {
    const dir = app({ app: 'x', region: 'us-east-2' });
    try {
      const env: Record<string, string> = {};
      assert.strictEqual(regions.pinStackRegion(dir, env, () => ({ region: 'us-east-2', source: 'the AWS CLI profile' })), 'us-east-2');
      assert.deepStrictEqual(env, { AWS_REGION: 'us-east-2', AWS_DEFAULT_REGION: 'us-east-2' });
      // The profile names another Region: refused, so a second app and stack are never made there.
      assert.throws(() => regions.pinStackRegion(dir, {}, () => ({ region: 'eu-west-1', source: 'the AWS CLI profile' })), /The AWS CLI's Region is eu-west-1 \(from the AWS CLI profile\), but this app's stack lives in us-east-2/);
      // None set: refused, with the recorded Region in the fix.
      assert.throws(() => regions.pinStackRegion(dir, {}, () => undefined), /No AWS Region is set for the AWS CLI, and this app's stack lives in us-east-2.*aws configure set region us-east-2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('refuses when cdk.json names another region or none, since the CDK Blocks tasks read it', () => {
    for (const cdk of [{ app: 'x', region: 'us-west-2' }, { app: 'x' }]) {
      const dir = app(cdk);
      try {
        assert.throws(() => regions.readStackRegion(dir), /cdk\.json has .* but this app's stack lives in us-east-2/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('the platform CLI: AWS CLI v2 first, a binary of the same name on PATH second', () => {
  type Spawned = { bin: string; args: string[] };
  /** A spawnCli stand-in: `replies[bin]` answers each call to that binary. */
  function fakeSpawn(replies: Record<string, (args: string[]) => { code: number | null; stdout?: string; stderr?: string; missing?: boolean }>) {
    const calls: Spawned[] = [];
    const spawn = (_cwd: string, bin = '') => (args: string[]) => {
      calls.push({ bin, args });
      const r = replies[bin]?.(args) ?? { code: null, missing: true };
      return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', missing: r.missing };
    };
    return { spawn, calls };
  }
  const ok = () => ({ code: 0, stdout: '{}' });
  // What AWS CLI v2 prints for a subcommand it doesn't have (an older v2).
  const invalidChoice = () => ({ code: 252, stderr: 'usage: aws [options] <command>\naws: error: argument command: Invalid choice, valid choices are:\n' });

  it('uses `aws <cli>` when AWS CLI v2 has it, probing once with help', () => {
    const { spawn, calls } = fakeSpawn({ aws: ok, [PLATFORM_CLI]: ok });
    const cli = step.platformCli('.', { spawn });
    assert.strictEqual(cli(['help']).code, 0);
    cli(['app', 'get', '--app', 'a']);
    assert.deepStrictEqual(calls, [{ bin: 'aws', args: [PLATFORM_CLI, 'help'] }, { bin: 'aws', args: [PLATFORM_CLI, 'app', 'get', '--app', 'a'] }]);
  });

  it('keeps the AWS CLI form when its help fails for another reason, such as no man-page renderer', async () => {
    // AWS CLI v2 on a slim image: `help` can't render, the real calls work.
    const noGroff = (args: string[]) =>
      args[1] === 'help' ? { code: 255, stderr: 'Could not find executable named "groff or mandoc"' }
        : args[1] === 'domain' ? { code: 0, stdout: '{"domains":[],"defaultDomains":[]}' } : ok();
    const { spawn, calls } = fakeSpawn({ aws: noGroff, [PLATFORM_CLI]: ok });
    const cli = step.platformCli('.', { spawn });
    cli(['help']);
    cli(['app', 'get']);
    assert.deepStrictEqual(calls.map((c) => c.bin), ['aws', 'aws'], 'no fallback to the binary on PATH');
    const { opts } = options({ cli: step.platformCli('.', { spawn: fakeSpawn({ aws: noGroff }).spawn }) });
    await step.runPlatformDeploy(opts);
  });

  it('probes the binary on PATH with --version', () => {
    const { spawn, calls } = fakeSpawn({ aws: () => ({ code: null, missing: true }), [PLATFORM_CLI]: ok });
    step.platformCli('.', { spawn })(['help']);
    assert.deepStrictEqual(calls[1], { bin: PLATFORM_CLI, args: ['--version'] });
  });

  it('falls back to the binary on PATH when the AWS CLI is missing or lacks the subcommand', () => {
    for (const aws of [() => ({ code: null, missing: true }), invalidChoice]) {
      const { spawn, calls } = fakeSpawn({ aws, [PLATFORM_CLI]: ok });
      const cli = step.platformCli('.', { spawn });
      cli(['help']);
      cli(['env', 'get']);
      assert.deepStrictEqual(calls.map((c) => c.bin), ['aws', PLATFORM_CLI, PLATFORM_CLI]);
      assert.deepStrictEqual(calls[1].args, ['--version']);
      assert.deepStrictEqual(calls.at(-1)!.args, ['env', 'get']);
    }
  });

  it('reports missing, naming only the AWS CLI form, when neither is there, and retries on the next call', () => {
    const { spawn, calls } = fakeSpawn({ aws: invalidChoice });
    const cli = step.platformCli('.', { spawn });
    const r = cli(['help']);
    assert.strictEqual(r.missing, true);
    assert.strictEqual(r.stderr, `\`${PLATFORM_CLI_COMMAND}\`: no such subcommand`);
    cli(['help']);
    assert.strictEqual(calls.filter((c) => c.bin === 'aws').length, 2);
  });

  it('step 1 turns a missing CLI into the AWS CLI v2 install step', async () => {
    const { spawn } = fakeSpawn({ aws: invalidChoice });
    const { opts } = options({ cli: step.platformCli('.', { spawn }) });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, /CLI is not available \(.*no such subcommand\)/);
      assert.match(err.next, new RegExp(`^Install or update to the latest AWS CLI v2, check it with \`${re(PLATFORM_CLI_COMMAND)} help\``));
      return true;
    });
  });

  it('on Windows, starts aws through cmd.exe, and an aws cmd.exe cannot find falls back', () => {
    assert.deepStrictEqual(step.commandFor('aws', [PLATFORM_CLI, 'help'], 'win32'), { command: `aws ${PLATFORM_CLI} help`, args: [], shell: true });
    const dir = mkdtempSync(join(tmpdir(), 'platform-win-aws-'));
    try {
      const missing = join(dir, 'missing');
      writeFileSync(missing, '#!/bin/sh\necho "\'aws\' is not recognized as an internal or external command," >&2\nexit 1\n');
      chmodSync(missing, 0o755);
      const present = join(dir, 'present');
      writeFileSync(present, '#!/bin/sh\necho "$@"\n');
      chmodSync(present, 0o755);
      const spawn = (cwd: string, bin = '', t?: number) => step.spawnCli(cwd, bin === 'aws' ? missing : present, t ?? 5000, 'win32');
      const cli = step.platformCli(dir, { spawn });
      assert.strictEqual(cli(['help']).code, 0);
      assert.strictEqual(cli(['app', 'list']).stdout.trim(), 'app list');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('step 1 and a missing app', () => {
  it('only a literal createPlatformApp: true lets step 1 create the app', () => {
    assert.strictEqual(step.mayCreatePlatformApp({ createPlatformApp: true }), true);
    for (const c of [{}, { createPlatformApp: false }, { createPlatformApp: 'false' }, { createPlatformApp: 'true' }, { createPlatformApp: 1 }, null]) {
      assert.strictEqual(step.mayCreatePlatformApp(c), false, JSON.stringify(c));
    }
  });

  it('deploy.ts passes the config through mayCreatePlatformApp', () => {
    const src = readFileSync(join(TEMPLATE, 'scripts', 'deploy.ts'), 'utf-8');
    assert.match(src, /createApp: mayCreatePlatformApp\(readJson\(join\(projectRoot, '\.cdk-blocks', 'config\.json'\)\)\),/);
  });

  it('step 1 creates only when createApp is exactly true', async () => {
    for (const createApp of [undefined, 'true', 1]) {
      const { cli, calls } = fakeCli({ 'app get': { code: 249, stderr: 'not found' } });
      const { opts } = options({ cli, createApp });
      await assert.rejects(step.runPlatformDeploy(opts), /step 1 creates an app only for a project made with --host/, String(createApp));
      assert.ok(!calls.some((c) => c.args[0] === 'create'));
    }
  });

  it('an old config without the key stops on a not-found app, with how to fix it', async () => {
    const { cli, calls } = fakeCli({ 'app get': { code: 249, stderr: 'not found' } });
    const { opts } = options({ cli, createApp: step.mayCreatePlatformApp({ stackId: 'x', region: 'us-east-2' }) });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, /not found in us-east-2, and step 1 creates an app only for a project made with --host/);
      assert.match(err.next, /Otherwise create the app \(`[^`]* create --name notes --region us-east-2`\), or, for a --host project, set "createPlatformApp": true/);
      return true;
    });
    assert.ok(!calls.some((c) => c.args[0] === 'create'));
  });

  it('a backend added to an existing app never creates one: not found means another Region', async () => {
    const { cli, calls } = fakeCli({ 'app get': { code: 249, stderr: 'not found' } });
    const { opts, stacks } = options({ cli, createApp: false, region: 'us-east-2' });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.match(err.message, /app notes was not found in us-east-2, and step 1 creates an app only for a project made with --host/);
      assert.match(err.next, /set AWS_REGION to it and change "region" in both .*create the app .*"createPlatformApp": true/);
      return true;
    });
    assert.ok(!calls.some((c) => c.args[0] === 'create'));
    assert.strictEqual(stacks.length, 0);
  });
  it('a new app is created, and the log names the Region', async () => {
    const { cli, calls } = fakeCli({ 'app get': { code: 249, stderr: 'not found' } });
    const { opts, lines } = options({ cli, region: 'eu-west-1' });
    await step.runPlatformDeploy(opts);
    assert.ok(calls.some((c) => c.args[0] === 'create'));
    assert.ok(lines.some((l) => /app notes doesn't exist in eu-west-1 yet\. Creating it there\./.test(l)), lines.join('\n'));
  });
});

describe('step 1 in the AWS CLI Region', () => {
  it('passes the Region on every call and in every printed command, and warns outside the listed Regions', async () => {
    const { cli, calls } = fakeCli({ 'var set': { code: 1, stderr: 'x' } });
    const { opts, lines } = options({ cli, region: 'ca-central-1' });
    await assert.rejects(step.runPlatformDeploy(opts), (err: any) => {
      assert.strictEqual(err.next, 'Fix the cause, then run: npm run deploy (it sets every variable again)');
      return true;
    });
    for (const c of calls.filter((c) => c.args[0] !== 'help')) assert.deepStrictEqual(c.args.slice(c.args.indexOf('--region'), c.args.indexOf('--region') + 2), ['--region', 'ca-central-1'], c.args.join(' '));
    assert.ok(lines.some((l) => /ca-central-1 is not one of the Regions .* lists \(us-east-1, us-east-2/.test(l)), lines.join('\n'));
    assert.strictEqual(step.regionWarning('eu-north-1'), undefined);
    assert.strictEqual(step.platformCommand(['deploy', '--env', 'production'], 'eu-west-1'), `${PLATFORM_CLI_COMMAND} deploy --env production --region eu-west-1`);
  });
});

describe('step 1 reads both spellings of the domain list', () => {
  it('camelCase and PascalCase top-level keys give the same URLs', async () => {
    const host = `notes-a1b2c3.${DOMAIN}`;
    const entries = [{ DomainName: host, EnvironmentName: 'production', Url: `https://${host}` }];
    const custom = [{ DomainName: 'www.example.com', DomainStatus: 'ACTIVE', EnvironmentName: 'production' }];
    for (const list of [{ domains: custom, defaultDomains: entries }, { Domains: custom, DefaultDomains: entries }]) {
      assert.strictEqual(step.appHostFromDomains(list), host);
      assert.deepStrictEqual(step.customDomainNames(list, 'production'), ['www.example.com']);
      const { cli } = fakeCli({ 'domain list': { code: 0, stdout: JSON.stringify(list) } });
      const { opts, stacks } = options({ cli });
      await step.runPlatformDeploy(opts);
      assert.strictEqual(stacks[0].appHost, host, Object.keys(list).join(','));
      assert.strictEqual(stacks[0].publicOrigin, 'https://www.example.com');
    }
  });
});

describe('step 1 counts variables the way the platform limit does', () => {
  it('as the JSON of names and values', () => {
    const list = { Variables: [{ Key: 'A', Value: 'b"c' }, { Key: 'BLOCKS_API_URL', Value: 'old' }] };
    assert.strictEqual(step.envVarsBytes(list, [['BLOCKS_API_URL', 'new']]), Buffer.byteLength(JSON.stringify({ A: 'b"c', BLOCKS_API_URL: 'new' })));
  });
});

describe('--platform-env names', () => {
  it('takes 1 to 40 lowercase letters, digits and single hyphens', () => {
    for (const ok of ['qa', 'staging-eu', 'a1', 'x'.repeat(40)]) assert.strictEqual(step.parseDeployArgs(['--platform-env', ok]).platformEnv, ok);
    for (const bad of ['Prod', 'a--b', 'a b', 'x'.repeat(41), 'a_b']) assert.throws(() => step.parseDeployArgs(['--platform-env', bad]), /1 to 40 lowercase letters/, bad);
  });
});
