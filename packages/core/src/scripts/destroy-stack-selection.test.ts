// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { type AssemblyStackNode, buildSandboxDeployArgs, cdkAppCommand } from './sandbox.js';
import { selectProductionStacks, stackExists } from './destroy.js';

// A destroy must select the stacks its deploy creates. With no selector,
// `cdk destroy` refuses an app with more than one top-level stack ("Since
// this app includes more than a single stack, specify which stacks to use ...
// or specify `--all`"), so an app deployed with `--all` (e.g. a Lambda@Edge
// `edge-lambda-stack-*` outside us-east-1, a `Vpc.fromLookup` reference stack,
// or Hosting's us-east-1 CloudFront monitoring stack) could never be destroyed.
// The sandbox destroy passes `--all`: a sandbox owns every stack it synthesizes.
// The production destroy names the app stack and its monitoring stack, and
// nothing else. The real destroy functions run in a child process against fake
// `npm`/`npx` binaries that record their argv, so no CDK or AWS call is made.
// The fakes are POSIX shell scripts (no `.cmd`).

const skip = process.platform === 'win32';
let root: string;
let argvLog: string;
let cdkLog: string;
let synthLog: string;
let synthsLog: string;
let deletedLog: string;

before(() => {
  if (skip) return;
  root = mkdtempSync(join(tmpdir(), 'bb-destroy-select-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  argvLog = join(root, 'argv.log');
  cdkLog = join(root, 'cdk.log');
  synthLog = join(root, 'synth.log');
  synthsLog = join(root, 'synths.log');
  deletedLog = join(root, 'deleted.log');
  for (const name of ['npm', 'npx']) {
    const file = join(bin, name);
    // Records its argv in argv.log. cdk.log gets the working directory, the stage
    // environment, and whether the `--app` directory held an assembly; deleted.log
    // gets the manifest of every assembly a destroy was given.
    writeFileSync(
      file,
      // `cdk synth` and `cdk list` write the manifest in ZZ_MANIFEST into the `--output` directory and
      // record their argv, environment and working directory in synth.log, not in argv.log; synths.log gets a line per synth.
      `#!/bin/sh\ncase " $* " in *" synth "*|*" list "*) printf '%s\\n' "$@" "stage=$BLOCKS_STAGE mark=$ZZ_MARK" "app=$BLOCKS_CDK_APP_ENTRY" "cwd=$PWD" > "${synthLog}"\necho synth >> "${synthsLog}"\n` +
        `prev=\nfor a in "$@"; do if [ "$prev" = --output ]; then ` +
        `/bin/mkdir -p "$a" && printf '%s' "$ZZ_MANIFEST" > "$a/manifest.json"; fi; prev=$a; done\n` +
        // What the synth writes to stderr, and its exit status.
        `if [ -n "$ZZ_SYNTH_STDERR" ]; then printf '%s\\n' "$ZZ_SYNTH_STDERR" >&2; fi\nexit "\${ZZ_SYNTH_EXIT:-0}";;\nesac\n` +
        `prev=\nfor a in "$@"; do if [ "$prev" = --app ]; then ` +
        `{ /bin/cat "$a/manifest.json" 2>/dev/null || printf missing; echo; } >> "${deletedLog}"; fi; prev=$a; done\n` +
        `echo "cwd=$PWD" > "${cdkLog}"\n` +
        `echo "stage=$BLOCKS_STAGE mark=$ZZ_MARK" >> "${cdkLog}"\n` +
        `prev=\nfor a in "$@"; do ` +
        `if [ "$prev" = --app ] && [ -e "$a/manifest.json" ]; then echo assembly-seen >> "${cdkLog}"; fi; prev=$a; done\n` +
        `printf '%s\\n' "$@" > "${argvLog}"\n` +
        `if [ -n "$ZZ_HANG_DESTROY" ]; then exec /bin/sleep 60; fi\n` +
        // A destroy that can never succeed: the retry loop stops at once on this line.
        `if [ -n "$ZZ_FAIL_DESTROY" ]; then echo 'Error: Region is missing' >&2; exit 1; fi\n`,
    );
    chmodSync(file, 0o755);
  }
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

/** Run `call` in a child ESM process with `mod` bound to `modulePath`; return the argv the fake binary recorded. */
function recordDestroyArgv(modulePath: string, call: string): string[] {
  rmSync(argvLog, { force: true });
  const moduleUrl = new URL(modulePath, import.meta.url).href;
  const script = `const mod = await import(${JSON.stringify(moduleUrl)}); await ${call};`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    // HOME without ~/.aws and no Region; the callers fake the credential check,
    // so the child never reaches AWS. PATH holds only the fake binaries.
    env: { PATH: join(root, 'bin'), HOME: root, USERPROFILE: root, CDK_DISABLE_CLI_TELEMETRY: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  return readFileSync(argvLog, 'utf-8').split('\n').filter(Boolean);
}

/**
 * `destroySandbox`'s body with the real cdk destroy (the fake npm binary) and retry, but no AWS:
 * no Region or credentials check, and no SSM delete (this app has no `.cdk-blocks/config.json`).
 */
const sandboxDestroy = (destroy: string) =>
  "mod.runSandboxDestroy('cdk-blocks/index.ts', { checkCredentials: async () => {}, " +
  `retryClients: mod.destroyRetryClients, destroy: ${destroy}, deleteSecrets: async () => [] })`;
const SANDBOX_DESTROY = sandboxDestroy('mod.runDestroyWithRetries');

describe('destroy selects the stacks its deploy creates', { skip }, () => {
  it('destroySandbox runs `cdk destroy --all`, like the sandbox deploy', () => {
    const deployArgs = buildSandboxDeployArgs({ outDir: '.cdk-blocks-sandbox', projectRoot: '/app' });
    assert.ok(deployArgs.includes('--all'), `expected --all in the sandbox deploy: ${deployArgs.join(' ')}`);
    const argv = recordDestroyArgv('./sandbox.js', SANDBOX_DESTROY);
    assert.ok(argv.includes('destroy'), `expected a cdk destroy, got: ${argv.join(' ')}`);
    assert.ok(argv.includes('--all'), `expected --all in: ${argv.join(' ')}`);
    assert.ok(argv.includes('--force'), `expected --force in: ${argv.join(' ')}`);
    // It deletes from the assembly the synth wrote, without a second synth or cdk.json `build`.
    const assembly = argv[argv.indexOf('--app') + 1];
    assert.ok(assembly.startsWith(join(realpathSync(root), '.cdk-blocks-sandbox', 'sandbox-destroy-')), assembly);
    assert.ok(argv.includes('--build='), argv.join(' '));
    assert.match(readFileSync(cdkLog, 'utf-8'), /^assembly-seen$/m);

    const synth = readFileSync(synthLog, 'utf-8').split('\n');
    assert.strictEqual(synth[synth.indexOf('--output') + 1], assembly, `expected --output in: ${synth.join(' ')}`);
    assert.ok(synth.includes(`cwd=${realpathSync(root)}`), synth.join(' '));
    // sandboxMode=true keeps `--all --force` on this sandbox's stacks; without it the app names its stack `<app>-prod`.
    assert.strictEqual(synth[synth.indexOf('sandboxMode=true') - 1], '--context', `expected --context sandboxMode=true in: ${synth.join(' ')}`);
    // The same projectRoot as the sandbox deploy (the working directory), so both resolve the same stack names.
    const projectRoot = `projectRoot=${realpathSync(root)}`;
    assert.strictEqual(synth[synth.indexOf(projectRoot) - 1], '--context', `expected --context ${projectRoot} in: ${synth.join(' ')}`);
    // A destroy doesn't deploy the frontend, so Hosting reuses an existing build.
    assert.strictEqual(synth[synth.indexOf('reuseFrontendBuild=true') - 1], '--context', `expected --context reuseFrontendBuild=true in: ${synth.join(' ')}`);
    // The --app command names no path: the backend entry reaches CDK in its environment.
    assert.strictEqual(synth[synth.indexOf('--app') + 1], cdkAppCommand());
    assert.ok(synth.includes('app=cdk-blocks/index.ts'), synth.join(' '));
  });

  /** The assembly directories of sandbox destroys in the project. */
  const sandboxAssemblies = () =>
    readdirSync(join(root, '.cdk-blocks-sandbox')).filter((name) => name.startsWith('sandbox-destroy-'));

  /** Run the sandbox destroy in a child; `signals` are sent once its `cdk destroy` runs, and `onOutput` gets all it printed so far. */
  async function runSandbox(env: NodeJS.ProcessEnv, signals: NodeJS.Signals[] = [], onOutput: (output: string) => void = () => {}) {
    rmSync(argvLog, { force: true });
    const moduleUrl = new URL('./sandbox.js', import.meta.url).href;
    const script = `const mod = await import(${JSON.stringify(moduleUrl)}); await ${SANDBOX_DESTROY};`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      env: { PATH: join(root, 'bin'), HOME: root, CDK_DISABLE_CLI_TELEMETRY: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk;
        onOutput(output);
      });
    }
    const closed = once(child, 'close');
    let during: string[] = [];
    if (signals.length > 0) {
      while (!existsSync(argvLog) && child.exitCode === null) await sleep(25);
      during = sandboxAssemblies();
      for (const [index, signal] of signals.entries()) {
        // Real signals to a real process: a repeat within 2s counts as the same delivery (see decideSignalResponse).
        if (index > 0) await sleep(2300);
        child.kill(signal);
      }
    }
    const [code] = await closed;
    return { code, output, during };
  }

  it('destroySandbox removes its assembly after a success, a final failure and an abort', async () => {
    const success = await runSandbox({});
    assert.strictEqual(success.code, 0, success.output);
    assert.deepStrictEqual(sandboxAssemblies(), [], 'after a success');
    const failure = await runSandbox({ ZZ_FAIL_DESTROY: '1', BLOCKS_LOG_LEVEL: 'quiet' });
    assert.notStrictEqual(failure.code, 0, failure.output);
    assert.match(failure.output, /Destroy failed: no AWS Region is set/);
    assert.deepStrictEqual(sandboxAssemblies(), [], 'after a final failure');
    for (const signals of [['SIGINT'], ['SIGTERM', 'SIGTERM']] as NodeJS.Signals[][]) {
      const abort = await runSandbox({ ZZ_HANG_DESTROY: '1' }, signals);
      assert.strictEqual(abort.during.length, 1, abort.output);
      assert.match(abort.output, new RegExp(`aborted by an operator signal \\(${signals[0]}\\)`));
      assert.deepStrictEqual(sandboxAssemblies(), [], `after ${signals.join(', ')}`);
    }
  });

  it('destroySandbox never uses an assembly that a crashed run left behind', () => {
    const left = join(root, '.cdk-blocks-sandbox', 'sandbox-destroy-crash1');
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, 'manifest.json'), '{"mark":"crashed"}');
    rmSync(deletedLog, { force: true });
    try {
      const argv = recordDestroyArgv('./sandbox.js', SANDBOX_DESTROY);
      assert.notStrictEqual(argv[argv.indexOf('--app') + 1], realpathSync(left));
      assert.doesNotMatch(readFileSync(deletedLog, 'utf-8'), /crashed/);
    } finally {
      rmSync(left, { recursive: true, force: true });
    }
  });

  it('two interleaved sandbox destroys of one project each delete only their own assembly', () => {
    rmSync(deletedLog, { force: true });
    rmSync(synthsLog, { force: true });
    // A synthesizes; B synthesizes; A deletes; B deletes and finishes; A retries.
    const b = sandboxDestroy('async (b) => { await b.beforeAttempt(); await a.runDestroy(); await b.runDestroy(); }');
    const a = sandboxDestroy(
      `async (a) => { await a.beforeAttempt(); process.env.ZZ_MANIFEST = '{"mark":"B"}'; await ${b}; await a.beforeAttempt(); await a.runDestroy(); }`,
    );
    recordDestroyArgv('./sandbox.js', `(process.env.ZZ_MANIFEST = '{"mark":"A"}', ${a})`);
    assert.deepStrictEqual(readFileSync(deletedLog, 'utf-8').trim().split('\n'), ['{"mark":"A"}', '{"mark":"B"}', '{"mark":"A"}']);
    // One synth each: A's retry deletes from the assembly it already has.
    assert.strictEqual(readFileSync(synthsLog, 'utf-8'), 'synth\nsynth\n');
    assert.deepStrictEqual(sandboxAssemblies(), []);
  });

  it('destroySandbox waits for another synth of the checkout without using up a retry, and holds no lock afterwards', async () => {
    const lockFile = join(root, '.cdk-blocks-sandbox', 'synth.pid');
    mkdirSync(join(root, '.cdk-blocks-sandbox'), { recursive: true });
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ppid: 1, port: 0, token: 'theirs', invocation: 'npm run deploy' }));
    rmSync(synthLog, { force: true });
    let synthsWhileHeld = false;
    try {
      const manifest = JSON.stringify({ version: '36.0.0', artifacts: { app: stackArtifact('us-east-1') } });
      const { code, output } = await runSandbox({ ZZ_MANIFEST: manifest }, [], (printed) => {
        if (!existsSync(lockFile) || !printed.includes('Waiting for `npm run deploy` (pid ')) return;
        synthsWhileHeld = existsSync(synthLog);
        rmSync(lockFile);
      });
      assert.strictEqual(code, 0, output);
      assert.match(output, /Waiting for `npm run deploy` \(pid \d+\) to finish its synth/);
      assert.match(output, /Sandbox destroyed!/);
      assert.doesNotMatch(output, /Retrying|could not read the synthesized stacks/);
    } finally {
      rmSync(lockFile, { force: true });
    }
    assert.ok(!synthsWhileHeld, 'no synth ran while the lock was held');
    assert.ok(existsSync(synthLog));
    assert.ok(!existsSync(lockFile));
  });
});

describe('the sandbox destroy with the real CDK CLI', { skip }, () => {
  it('deletes a sandbox whose handler does not compile and whose app has an error annotation', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bb-destroy-broken-')));
    // CloudFormation on loopback: the stack exists until it is deleted, and stays readable by its id.
    const id = 'arn:aws:cloudformation:us-east-1:111111111111:stack/broken/1';
    const deleted: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const stack = params.get('StackName') ?? '';
        const status = deleted.length > 0 ? 'DELETE_COMPLETE' : 'CREATE_COMPLETE';
        res.setHeader('content-type', 'text/xml');
        const action = params.get('Action');
        if (action === 'DeleteStack') {
          deleted.push(stack);
          res.end('<DeleteStackResponse><DeleteStackResult/></DeleteStackResponse>');
        } else if (action === 'DescribeStacks' && (deleted.length === 0 || stack === id)) {
          res.end(`<DescribeStacksResponse><DescribeStacksResult><Stacks><member><StackName>broken</StackName><StackId>${id}</StackId><StackStatus>${status}</StackStatus><CreationTime>2026-01-01T00:00:00Z</CreationTime></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`);
        } else if (action === 'DescribeStackEvents') {
          res.end('<DescribeStackEventsResponse><DescribeStackEventsResult><StackEvents/></DescribeStackEventsResult></DescribeStackEventsResponse>');
        } else if (action === 'GetCallerIdentity') {
          res.end('<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::111111111111:user/u</Arn><Account>111111111111</Account></GetCallerIdentityResult></GetCallerIdentityResponse>');
        } else {
          res.statusCode = 400;
          res.end('<ErrorResponse><Error><Type>Sender</Type><Code>ValidationError</Code><Message>not in this fake</Message></Error></ErrorResponse>');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve('aws-cdk/package.json'))), join(dir, 'node_modules'));
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
      writeFileSync(join(dir, 'handler.ts'), 'export const handler = async () => { return {;');
      writeFileSync(
        join(dir, 'index.cdk.ts'),
        "import { Annotations, App, Stack } from 'aws-cdk-lib';\n" +
          "import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';\n" +
          "const stack = new Stack(new App(), 'broken');\n" +
          "new NodejsFunction(stack, 'Fn', { entry: 'handler.ts' });\n" +
          "Annotations.of(stack).addError('wrong');\n",
      );
      const moduleUrl = new URL('./sandbox.js', import.meta.url).href;
      // One attempt: a failed one would wait a minute before the next.
      const script =
        `const mod = await import(${JSON.stringify(moduleUrl)}); await mod.runSandboxDestroy('index.cdk.ts', { checkCredentials: async () => ({ account: '111111111111' }), ` +
        'retryClients: mod.destroyRetryClients, destroy: (deps) => mod.runDestroyWithRetries({ ...deps, retryDelays: [] }), deleteSecrets: async () => [] });';
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          TMPDIR: tmpdir(),
          CDK_DISABLE_CLI_TELEMETRY: '1',
          AWS_REGION: 'us-east-1',
          AWS_ACCESS_KEY_ID: 'AKIDTEST',
          AWS_SECRET_ACCESS_KEY: 'secret',
          AWS_ENDPOINT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        },
        timeout: 120_000,
      });
      assert.deepStrictEqual(deleted, [id]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A stack artifact of a cloud assembly manifest; by default in 111111111111, the account the fake STS verifies. */
function stackArtifact(region: string, dependencies: string[] = [], stackName?: string, account = '111111111111') {
  return {
    type: 'aws:cloudformation:stack',
    environment: `aws://${account}/${region}`,
    dependencies,
    properties: { templateFile: 'stack.template.json', ...(stackName ? { stackName } : {}) },
  };
}

describe('the production destroy', { skip }, () => {
  /**
   * Loopback STS and CloudFormation: GetCallerIdentity succeeds; DescribeStacks knows
   * the stacks in `live`, whatever the Region, and records `<region>:<stack>` in `lookups`.
   */
  let server: Server;
  let endpoint: string;
  const live = new Set(['live-prod']);
  const lookups: string[] = [];
  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const stackName = params.get('StackName') ?? '';
        res.setHeader('content-type', 'text/xml');
        if (params.get('Action') === 'GetCallerIdentity') {
          res.end('<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::111111111111:user/u</Arn><Account>111111111111</Account></GetCallerIdentityResult></GetCallerIdentityResponse>');
          return;
        }
        // The Region is in the credential scope of the signature: Credential=<key>/<date>/<region>/<service>/aws4_request.
        lookups.push(`${/Credential=[^/]+\/\d+\/([^/]+)\//.exec(req.headers.authorization ?? '')?.[1]}:${stackName}`);
        if (live.has(stackName)) {
          res.end(`<DescribeStacksResponse><DescribeStacksResult><Stacks><member><StackName>${stackName}</StackName><StackStatus>UPDATE_COMPLETE</StackStatus><CreationTime>2026-01-01T00:00:00Z</CreationTime></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`);
        } else {
          res.statusCode = 400;
          res.end(`<ErrorResponse><Error><Type>Sender</Type><Code>ValidationError</Code><Message>Stack with id ${stackName} does not exist</Message></Error></ErrorResponse>`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  /** The assembly directories of production destroys still in the project. */
  const assemblyDirs = () => readdirSync(join(root, '.cdk-blocks-sandbox')).filter((name) => name.startsWith('destroy-'));
  /** The value of `flag` in a recorded argv. */
  const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

  /**
   * Run the production destroy in a child, with a CDK app that synthesizes
   * `artifacts` (default: the one stack `stackName`, in us-east-1) and with
   * `deployed` as the stacks CloudFormation has; the server must keep
   * answering, so not execFileSync.
   */
  async function runDestroy(
    stackName: string,
    artifacts: Record<string, unknown> = { [stackName]: stackArtifact('us-east-1') },
    env: NodeJS.ProcessEnv = {},
    deployed: string[] = ['live-prod'],
  ): Promise<{ failed: boolean; output: string; cdkRan: boolean; argv: string[] }> {
    rmSync(argvLog, { force: true });
    rmSync(synthLog, { force: true });
    lookups.length = 0;
    live.clear();
    for (const stack of deployed) live.add(stack);
    const moduleUrl = new URL('./destroy.js', import.meta.url).href;
    const options = JSON.stringify({ cdkAppPath: 'cdk-blocks/index.cdk.ts', projectRoot: root, stackName });
    const script = `const mod = await import(${JSON.stringify(moduleUrl)}); await mod.destroy(${options});`;
    const run = promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      env: {
        PATH: join(root, 'bin'),
        HOME: root,
        CDK_DISABLE_CLI_TELEMETRY: '1',
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'AKIDTEST',
        AWS_SECRET_ACCESS_KEY: 'secret',
        AWS_ENDPOINT_URL_STS: endpoint,
        AWS_ENDPOINT_URL_CLOUDFORMATION: endpoint,
        ZZ_MANIFEST: JSON.stringify({ version: '36.0.0', artifacts }),
        ...env,
      },
      timeout: 60_000,
    });
    const { failed, stdout, stderr } = await run.then(
      (result) => ({ failed: false, ...result }),
      (error: { stdout: string; stderr: string }) => ({ failed: true, stdout: error.stdout, stderr: error.stderr }),
    );
    const cdkRan = existsSync(argvLog);
    const argv = cdkRan ? readFileSync(argvLog, 'utf-8').split('\n').filter(Boolean) : [];
    return { failed, output: `${stdout}${stderr}`, cdkRan, argv };
  }

  /** An app in eu-west-1 with Hosting's us-east-1 monitoring stack, a Lambda@Edge stack, a VPC lookup stack and an unrelated stack. */
  const hostedApp = (app: string) => ({
    [app]: stackArtifact('eu-west-1', [`${app}.assets`, 'edge-lambda-stack-c8', `${app}-vpc-ref`]),
    [`${app}.assets`]: { type: 'cdk:asset-manifest', properties: { file: `${app}.assets.json` } },
    [`${app}-CfMonitoring-0a1b2c3d`]: stackArtifact('us-east-1', [app]),
    'edge-lambda-stack-c8': stackArtifact('us-east-1'),
    [`${app}-vpc-ref`]: stackArtifact('eu-west-1'),
    'other-prod': stackArtifact('eu-west-1'),
  });
  const EU = { AWS_REGION: 'eu-west-1' };

  it('says there is nothing to delete, and runs no cdk destroy', async () => {
    const missing = await runDestroy('gone-prod');
    assert.strictEqual(missing.failed, false, missing.output);
    assert.match(missing.output, /There is no stack gone-prod in Region us-east-1; nothing to delete\./);
    assert.doesNotMatch(missing.output, /destroyed/);
    assert.strictEqual(missing.cdkRan, false);
    assert.deepStrictEqual(assemblyDirs(), [], 'the synthesized assembly is removed');
    const live = await runDestroy('live-prod');
    assert.strictEqual(live.cdkRan, true);
    assert.match(live.output, /Production stack destroyed/);
  });

  it('deletes the app stack and its CloudFront monitoring stack from the assembly it inspected, and nothing else', async () => {
    const run = await runDestroy('live-prod', hostedApp('live-prod'), EU, [
      'live-prod',
      'live-prod-CfMonitoring-0a1b2c3d',
      'edge-lambda-stack-c8',
      'other-prod',
    ]);
    assert.strictEqual(run.failed, false, run.output);
    // The assembly this destroy synthesized, then exactly the two stacks by id; no `--all`, and no
    // `--output` or `--context`, which would synthesize again. `--build=`: the CLI would run
    // cdk.json's build command again for an assembly, outside the synth lock.
    const assembly = valueOf(run.argv, '--app');
    assert.deepStrictEqual(run.argv, [
      'cdk',
      'destroy',
      '--app',
      assembly,
      '--build=',
      '--exclusively',
      'live-prod',
      'live-prod-CfMonitoring-0a1b2c3d',
      '--force',
    ]);
    assert.ok(assembly.startsWith(join(root, '.cdk-blocks-sandbox', 'destroy-')), assembly);
    // `cdk destroy` ran in the project root on the assembly the one synth wrote ...
    const cdk = readFileSync(cdkLog, 'utf-8');
    assert.match(cdk, new RegExp(`^cwd=${realpathSync(root)}$`, 'm'));
    assert.match(cdk, /^assembly-seen$/m);
    const synth = readFileSync(synthLog, 'utf-8').split('\n').filter(Boolean);
    assert.deepStrictEqual(synth.slice(0, 2), ['cdk', 'synth']);
    assert.strictEqual(valueOf(synth, '--output'), assembly);
    // ... which is removed once the stacks are gone.
    assert.deepStrictEqual(assemblyDirs(), [], 'the synthesized assembly is removed');
    // Each stack is looked up in its own Region, and the set is printed in the order CDK deletes it.
    assert.ok(lookups.includes('eu-west-1:live-prod'), lookups.join(' '));
    assert.ok(lookups.includes('us-east-1:live-prod-CfMonitoring-0a1b2c3d'), lookups.join(' '));
    assert.match(run.output, /Deleting live-prod-CfMonitoring-0a1b2c3d in Region us-east-1, then live-prod in Region eu-west-1/);
    assert.match(run.output, /Production stack destroyed/);
    // What the app stack depended on stays, and is reported with its Region and the command to delete it ...
    assert.match(run.output, /Not deleted: live-prod depended on this stack, which `npm run destroy` never deletes:/);
    assert.match(run.output, /^ {5}edge-lambda-stack-c8 in Region us-east-1$/m);
    assert.match(run.output, /^ {5}NODE_OPTIONS="--conditions=cdk" npx cdk destroy --exclusively edge-lambda-stack-c8$/m);
    // ... but not a lookup stack that was never deployed, nor a stack the app stack has nothing to do with.
    assert.doesNotMatch(run.output, /live-prod-vpc-ref|other-prod/);
  });

  it('synthesizes each destroy into its own directory, removed after a successful and after a failed destroy', async () => {
    const first = await runDestroy('live-prod');
    const second = await runDestroy('live-prod');
    assert.strictEqual(first.failed, false, first.output);
    assert.strictEqual(second.failed, false, second.output);
    // Two destroys of one checkout never share an assembly: neither can replace the one the other checked.
    assert.notStrictEqual(valueOf(first.argv, '--app'), valueOf(second.argv, '--app'));
    assert.deepStrictEqual(assemblyDirs(), []);
    // quiet: the retry loop reads the retained output, and stops at once on a failure no retry can fix.
    const failing = await runDestroy('live-prod', undefined, { ZZ_FAIL_DESTROY: '1', BLOCKS_LOG_LEVEL: 'quiet' });
    assert.strictEqual(failing.failed, true, failing.output);
    assert.strictEqual(failing.cdkRan, true);
    assert.match(failing.output, /Destroy failed: no AWS Region is set/);
    assert.ok(![valueOf(first.argv, '--app'), valueOf(second.argv, '--app')].includes(valueOf(failing.argv, '--app')));
    assert.deepStrictEqual(assemblyDirs(), [], 'the assembly of a failed destroy is removed too');
    // A refused selection never reaches cdk destroy, and leaves no assembly either.
    const refused = await runDestroy('live-prod', { 'my-blocks-stack-prod': stackArtifact('us-east-1') });
    assert.strictEqual(refused.failed, true);
    assert.deepStrictEqual(assemblyDirs(), []);
  });

  it('stops, and deletes nothing, when another stack depends on the app stack', async () => {
    const run = await runDestroy(
      'live-prod',
      {
        ...hostedApp('live-prod'),
        'reports-prod': stackArtifact('eu-west-1', ['live-prod']),
        // Named like a monitoring stack, but not in us-east-1: not Hosting's.
        'live-prod-CfMonitoring-9f8e7d6c': stackArtifact('eu-west-1', ['live-prod']),
      },
      EU,
    );
    assert.strictEqual(run.failed, true, run.output);
    assert.strictEqual(run.cdkRan, false);
    assert.match(
      run.output,
      /reports-prod, live-prod-CfMonitoring-9f8e7d6c depend on live-prod, and `npm run destroy` deletes only live-prod and the CloudFront monitoring stack that Hosting adds for it; nothing was deleted\. Delete reports-prod, live-prod-CfMonitoring-9f8e7d6c first, then re-run `npm run destroy`\./,
    );
    assert.deepStrictEqual(lookups, [], 'no stack is looked up once the selection is refused');
  });

  it('prints the warnings of the synth, which do not stop it in strict mode', async () => {
    const warning = 'WARNING the app is risky (Construct Annotations)\n   live-prod/Thing';
    const run = await runDestroy('live-prod', undefined, { ZZ_SYNTH_STDERR: warning, BLOCKS_LOG_LEVEL: 'normal' });
    assert.strictEqual(run.failed, false, run.output);
    assert.strictEqual(run.cdkRan, true);
    assert.ok(run.output.includes(warning), run.output);
    const synth = readFileSync(synthLog, 'utf-8').split('\n');
    assert.ok(synth.includes('--strict=false'), synth.join(' '));
    // An error annotation must still fail the synth.
    assert.ok(!synth.includes('--ignore-errors'), synth.join(' '));
    // Colored, as with FORCE_COLOR.
    const colored = await runDestroy('live-prod', undefined, { ZZ_SYNTH_STDERR: `\x1b[33m${warning}\x1b[39m` });
    assert.ok(colored.output.includes(warning), colored.output);
    const quiet = await runDestroy('live-prod', undefined, { ZZ_SYNTH_STDERR: warning, BLOCKS_LOG_LEVEL: 'quiet' });
    assert.doesNotMatch(quiet.output, /WARNING/);
    // Other output of the synth is not the destroy's, with or without a warning.
    const bundled = await runDestroy('live-prod', undefined, { ZZ_SYNTH_STDERR: 'Bundling asset live-prod/Fn...' });
    assert.doesNotMatch(bundled.output, /Bundling/);
    const older = '[Warning at /live-prod/Other] the app is old';
    const mixed = await runDestroy('live-prod', undefined, {
      ZZ_SYNTH_STDERR: `Bundling asset live-prod/Fn...\ncdk-blocks/index.cdk.ts:3:1\n${warning}\nfrom the app\n${older}\nNOTICES`,
    });
    assert.ok(mixed.output.includes(`cdk-blocks/index.cdk.ts:3:1\n${warning}\n${older}\n`), mixed.output);
    assert.doesNotMatch(mixed.output, /Bundling|from the app|NOTICES/);
  });

  it('stops, deletes nothing and says what to do when the synth fails', async () => {
    // The manifest is there and names a deployed stack: only the exit status stops the destroy.
    const error = 'ERROR the app is wrong (Construct Annotations)\n   live-prod/Thing\nSynthesis finished with errors';
    const run = await runDestroy('live-prod', undefined, { ZZ_SYNTH_STDERR: error, ZZ_SYNTH_EXIT: '1', BLOCKS_LOG_LEVEL: 'quiet' });
    assert.strictEqual(run.failed, true, run.output);
    assert.strictEqual(run.cdkRan, false);
    assert.deepStrictEqual(lookups, []);
    assert.ok(run.output.includes(`so nothing was deleted: ${error}\nFix the error, then run \`npm run destroy\` again.`), run.output);
    assert.doesNotMatch(run.output, /CloudFormation console/);
    assert.deepStrictEqual(assemblyDirs(), []);

    // A refused stack name: the message says where to delete the stack, not to fix the name and retry.
    const refused = "ERROR Stack name 'aws-shop-prod' starts with 'aws'. (Construct Annotations)\n   Shop\nSynthesis finished with errors";
    const env = { ZZ_SYNTH_STDERR: refused, ZZ_SYNTH_EXIT: '1' };
    const app = { Shop: stackArtifact('us-east-1', [], 'aws-shop-prod'), 'live-prod': stackArtifact('us-east-1') };
    const reserved = await runDestroy('aws-shop-prod', app, env, ['aws-shop-prod']);
    assert.strictEqual(reserved.failed, true, reserved.output);
    assert.strictEqual(reserved.cdkRan, false);
    assert.match(reserved.output, /If aws-shop-prod is already deployed.*CloudFormation console, in the account and Region of your production deploy\./);
    assert.doesNotMatch(reserved.output, /Fix the error/);
    // That command would run without .env.production and BLOCKS_STAGE.
    assert.doesNotMatch(reserved.output, /cdk destroy/);
    // Refused on another stack than the one to delete: never suggest deleting that one.
    const other = await runDestroy('live-prod', app, env);
    assert.strictEqual(other.failed, true, other.output);
    assert.doesNotMatch(other.output, /CloudFormation console/);
    assert.match(other.output, /Fix the error, then run `npm run destroy` again\./);
    assert.deepStrictEqual(assemblyDirs(), []);
  });

  it('finishes a teardown that left the monitoring stack behind', async () => {
    const run = await runDestroy('half-prod', hostedApp('half-prod'), EU, ['half-prod-CfMonitoring-0a1b2c3d']);
    assert.strictEqual(run.failed, false, run.output);
    assert.match(
      run.output,
      /There is no stack half-prod in Region eu-west-1; deleting what is left of the app: half-prod-CfMonitoring-0a1b2c3d in Region us-east-1\./,
    );
    assert.deepStrictEqual(run.argv.slice(5), ['--exclusively', 'half-prod', 'half-prod-CfMonitoring-0a1b2c3d', '--force']);
    assert.match(run.output, /Production stack destroyed/);
  });

  it('says there is nothing to delete when neither the app stack nor its monitoring stack exists', async () => {
    const run = await runDestroy('gone-prod', hostedApp('gone-prod'), EU, ['edge-lambda-stack-c8', 'other-prod']);
    assert.strictEqual(run.failed, false, run.output);
    assert.match(
      run.output,
      /There is no stack gone-prod in Region eu-west-1, and no stack gone-prod-CfMonitoring-0a1b2c3d in Region us-east-1; nothing to delete\./,
    );
    assert.strictEqual(run.cdkRan, false);
    assert.deepStrictEqual(lookups.sort(), ['eu-west-1:gone-prod', 'us-east-1:gone-prod-CfMonitoring-0a1b2c3d']);
  });

  // The destroy's own lookups use the credentials CDK destroys with, in the account STS verified.
  // A stack name looked up for another account's stack would find a stack of this account, or
  // none, and "none" must not read as "nothing to delete".
  it('makes no AWS call of its own for a stack pinned to another account, and still hands it to cdk destroy', async () => {
    const run = await runDestroy('gone-prod', {
      'gone-prod': stackArtifact('us-east-1', ['shared-prod'], undefined, '222222222222'),
      'shared-prod': stackArtifact('us-east-1', [], undefined, '222222222222'),
    });
    assert.strictEqual(run.failed, false, run.output);
    assert.deepStrictEqual(lookups, []);
    assert.match(
      run.output,
      /Not looking up gone-prod \(account 222222222222\), shared-prod \(account 222222222222\), .*: these credentials are for account 111111111111\./,
    );
    assert.doesNotMatch(run.output, /nothing to delete/);
    assert.deepStrictEqual(run.argv.slice(5), ['--exclusively', 'gone-prod', '--force']);
    // The stack it depended on is unknown too, so it is listed as possibly still there.
    assert.match(run.output, /^ {5}shared-prod in Region us-east-1$/m);
  });

  it('makes no AWS call of its own when the account of the credentials could not be verified', async () => {
    // STS cannot be reached: the credential check warns and continues, as it always did.
    const run = await runDestroy('gone-prod', undefined, { AWS_ENDPOINT_URL_STS: 'http://127.0.0.1:9' });
    assert.strictEqual(run.failed, false, run.output);
    assert.deepStrictEqual(lookups, []);
    assert.match(run.output, /Not looking up gone-prod \(account 111111111111\), .*: the AWS account of these credentials could not be verified\./);
    assert.doesNotMatch(run.output, /nothing to delete/);
    assert.strictEqual(run.cdkRan, true);
  });

  it('refuses, and deletes nothing, when the CDK app does not define the named stack', async () => {
    const other = await runDestroy('live-prod', { 'my-blocks-stack-prod': stackArtifact('us-east-1') });
    assert.strictEqual(other.failed, true);
    assert.strictEqual(other.cdkRan, false);
    assert.match(
      other.output,
      /The CDK app \(cdk-blocks\/index\.cdk\.ts\) defines my-blocks-stack-prod, not live-prod, the production stack that \.cdk-blocks\/config\.json names; nothing was deleted\./,
    );
    // A stack whose construct id differs from its name is selected by the id, which is what the CDK CLI matches.
    const named = await runDestroy('live-prod', {
      Edge: stackArtifact('us-east-1'),
      App: stackArtifact('us-east-1', [], 'live-prod'),
    });
    assert.strictEqual(named.cdkRan, true, named.output);
    assert.deepStrictEqual(named.argv.slice(5), ['--exclusively', 'App', '--force']);
  });

  it('does not synthesize while another command of the checkout does, and holds no lock afterwards', async () => {
    // A synth stages the frontend in directories the checkout shares: the lock of a command that
    // still runs (this test process plays it) stops the destroy before its synth.
    const lockFile = join(root, '.cdk-blocks-sandbox', 'synth.pid');
    const theirLock = JSON.stringify({ pid: process.pid, ppid: 1, port: 0, token: 'theirs', invocation: 'npm run deploy' });
    mkdirSync(join(root, '.cdk-blocks-sandbox'), { recursive: true });
    writeFileSync(lockFile, theirLock);
    try {
      const blocked = await runDestroy('live-prod');
      assert.strictEqual(blocked.failed, true, blocked.output);
      assert.match(blocked.output, new RegExp(`\`npm run deploy\` \\(pid ${process.pid}\\) is generating the client and synthesizing this app`));
      assert.ok(!existsSync(synthLog), 'no synth ran');
      assert.strictEqual(blocked.cdkRan, false);
      assert.strictEqual(readFileSync(lockFile, 'utf-8'), theirLock);
    } finally {
      rmSync(lockFile, { force: true });
    }
    // A destroy that runs takes the lock for its synth only, and releases it.
    const live = await runDestroy('live-prod');
    assert.strictEqual(live.failed, false, live.output);
    assert.ok(!existsSync(lockFile));
  });

  it('loads .env.production before the Region check, as the production deploy does', async () => {
    writeFileSync(join(root, '.env.production'), 'AWS_REGION=us-east-1\nZZ_MARK=from-env-production\n');
    try {
      const live = await runDestroy('live-prod', undefined, { AWS_REGION: undefined });
      assert.strictEqual(live.failed, false, live.output);
      const synth = readFileSync(synthLog, 'utf-8').split('\n').filter(Boolean);
      // A destroy doesn't deploy the frontend, so Hosting reuses an existing build.
      assert.strictEqual(synth[synth.indexOf('reuseFrontendBuild=true') - 1], '--context', `expected --context reuseFrontendBuild=true in: ${synth.join(' ')}`);
      assert.strictEqual(synth[synth.indexOf(`projectRoot=${root}`) - 1], '--context', `expected --context projectRoot in: ${synth.join(' ')}`);
      // The destroy synthesizes the app with the production environment.
      assert.ok(synth.includes('stage=production mark=from-env-production'), synth.join(' '));
    } finally {
      rmSync(join(root, '.env.production'), { force: true });
    }
  });

  it('reads only "does not exist" as a missing stack', async () => {
    const failing = (error: Error) => ({ send: async () => Promise.reject(error) });
    const named = (name: string, message: string) => Object.assign(new Error(message), { name });
    const describe = (name: string) => name;
    assert.strictEqual(await stackExists({ send: async () => ({}) }, describe, 's'), true);
    assert.strictEqual(await stackExists(failing(named('ValidationError', 'Stack with id s does not exist')), describe, 's'), false);
    assert.strictEqual(await stackExists(failing(named('AccessDenied', 'not authorized')), describe, 's'), undefined);
    assert.strictEqual(await stackExists(failing(named('ValidationError', 'Rate exceeded')), describe, 's'), undefined);
  });

  it('looks a deployed stack up with the deploy credentials, in the Region given or configured', async () => {
    const moduleUrl = new URL('./destroy.js', import.meta.url).href;
    const lookup = async (env: Record<string, string>, options: Record<string, unknown>) => {
      const script = `const mod = await import(${JSON.stringify(moduleUrl)}); console.log(String(await mod.deployedStackExists(${JSON.stringify({ projectRoot: root, ...options })})));`;
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        cwd: root,
        env: { HOME: root, CDK_DISABLE_CLI_TELEMETRY: '1', ...env },
        timeout: 60_000,
      });
      return stdout.trim();
    };
    const aws = { AWS_ACCESS_KEY_ID: 'AKIDTEST', AWS_SECRET_ACCESS_KEY: 'secret', AWS_ENDPOINT_URL_CLOUDFORMATION: endpoint };
    assert.strictEqual(await lookup({ ...aws, AWS_REGION: 'us-east-1' }, { stackName: 'live-prod' }), 'true');
    assert.strictEqual(await lookup({ ...aws, AWS_REGION: 'us-east-1' }, { stackName: 'gone-prod' }), 'false');
    assert.strictEqual(await lookup(aws, { stackName: 'gone-prod', region: 'eu-west-1' }), 'false');
    // No Region to look in, or a lookup that fails otherwise: unknown.
    assert.strictEqual(await lookup(aws, { stackName: 'live-prod' }), 'undefined');
    const unreachable = { ...aws, AWS_ENDPOINT_URL_CLOUDFORMATION: 'http://127.0.0.1:9', AWS_REGION: 'us-east-1' };
    assert.strictEqual(await lookup(unreachable, { stackName: 'live-prod' }), 'undefined');
  });
});

describe('selectProductionStacks', () => {
  const node = (id: string, region: string | undefined, dependencies: string[] = [], stackName = id): AssemblyStackNode => ({
    id,
    selector: id,
    stackName,
    region,
    account: region ? '111111111111' : undefined,
    dependencies,
  });
  const app = node('zz-prod', 'eu-west-1', ['edge-lambda-stack-c8']);
  const monitoring = node('zz-prod-CfMonitoring-0a1b2c3d', 'us-east-1', ['zz-prod']);
  const edge = node('edge-lambda-stack-c8', 'us-east-1', ['shared']);
  const shared = node('shared', 'us-east-1');
  const unrelated = node('other-prod', 'eu-west-1');
  const ids = (stacks: AssemblyStackNode[]) => stacks.map((stack) => stack.id);

  it('selects the app stack and its monitoring stack, and leaves what the app stack depends on', () => {
    const selection = selectProductionStacks([unrelated, monitoring, shared, edge, app], 'zz-prod');
    assert.deepStrictEqual(ids(selection.stacks), ['zz-prod', 'zz-prod-CfMonitoring-0a1b2c3d']);
    // Also what it depends on through another stack.
    assert.deepStrictEqual(ids(selection.upstream).sort(), ['edge-lambda-stack-c8', 'shared']);
  });

  it('selects an environment-agnostic app stack on its own', () => {
    const selection = selectProductionStacks([node('zz-prod', undefined)], 'zz-prod');
    assert.deepStrictEqual(ids(selection.stacks), ['zz-prod']);
    assert.deepStrictEqual(selection.upstream, []);
  });

  it('does not select a stack that only has the name of a monitoring stack', () => {
    const lookalike = node('zz-prod-CfMonitoring-0a1b2c3d', 'us-east-1');
    assert.deepStrictEqual(ids(selectProductionStacks([app, edge, shared, lookalike], 'zz-prod').stacks), ['zz-prod']);
  });

  it('refuses a stack that depends on the app stack and is not its monitoring stack', () => {
    for (const [foreign, names] of [
      // Another app's stack that reads from this one.
      [[node('reports-prod', 'eu-west-1', ['zz-prod'])], 'reports-prod depends on zz-prod'],
      // The monitoring name, outside us-east-1 or without the 8 hex digits.
      [[node('zz-prod-CfMonitoring-0a1b2c3d', 'eu-west-1', ['zz-prod'])], 'zz-prod-CfMonitoring-0a1b2c3d depends on zz-prod'],
      [[node('zz-prod-CfMonitoring-custom', 'us-east-1', ['zz-prod'])], 'zz-prod-CfMonitoring-custom depends on zz-prod'],
      // A stack that depends on the monitoring stack, so on the app stack through it.
      [[monitoring, node('dash', 'us-east-1', ['zz-prod-CfMonitoring-0a1b2c3d'])], 'dash depends on zz-prod'],
    ] as const) {
      assert.throws(
        () => selectProductionStacks([app, edge, shared, ...foreign], 'zz-prod'),
        (error: Error) => error.message.startsWith(`${names}, and \`npm run destroy\` deletes only zz-prod`) && /nothing was deleted/.test(error.message),
        names,
      );
    }
  });

  it('names the invocation the user ran', () => {
    assert.throws(
      () => selectProductionStacks([app, edge, shared, node('reports-prod', 'eu-west-1', ['zz-prod'])], 'zz-prod', 'npm run destroy -- --yes'),
      /Delete reports-prod first, then re-run `npm run destroy -- --yes`\./,
    );
  });

  it('refuses an app that does not define the named stack, listing its stacks as `cdk ls` does', () => {
    assert.throws(
      () => selectProductionStacks([node('Main', 'eu-west-1', [], 'zz-app-prod-main'), unrelated], 'zz-prod'),
      /defines Main \(zz-app-prod-main\), other-prod, not zz-prod, the production stack that \.cdk-blocks\/config\.json names; nothing was deleted\./,
    );
    assert.throws(() => selectProductionStacks([], 'zz-prod'), /defines no stack, not zz-prod/);
  });

  it('refuses two stacks with the production stack name', () => {
    assert.throws(
      () => selectProductionStacks([node('Eu', 'eu-west-1', [], 'zz-prod'), node('Us', 'us-east-1', [], 'zz-prod')], 'zz-prod'),
      /defines 2 stacks named zz-prod \(Eu in eu-west-1, Us in us-east-1\).*nothing was deleted/,
    );
  });

  it('without a stack name, selects the only stack of the app and refuses any other app', () => {
    assert.deepStrictEqual(ids(selectProductionStacks([unrelated], undefined).stacks), ['other-prod']);
    assert.throws(
      () => selectProductionStacks([app, monitoring, edge, shared], undefined),
      /was not given the production stack to delete; nothing was deleted\. Pass `stackName` to destroy\(\)\./,
    );
    assert.throws(() => selectProductionStacks([], undefined), /defines no stack, and the destroy was not given/);
  });

  it('refuses a stack id that the CDK CLI would read as a pattern', () => {
    assert.throws(
      () => selectProductionStacks([node('zz-*', 'eu-west-1', [], 'zz-prod'), unrelated], 'zz-prod'),
      /can't select zz-\* \(zz-prod\).*nothing was deleted/,
    );
  });
});
