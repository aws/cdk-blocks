// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nestedNpxEnv } from './greenfield.js';
import { PLATFORM_BUILD_OUTPUT_DIR, PLATFORM_CLI_COMMAND, PLATFORM_CONFIG_FILES, PLATFORM_HOST, PLATFORM_NAME, PLATFORM_NEXT_ADAPTER_PACKAGE, platformAppConfig, withExistingApp } from './hosting-platform.js';
const CONFIG_FILE = PLATFORM_CONFIG_FILES[0];

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, '../dist/index.js');
const FAKE_CNA = join(__dirname, '../test-fixtures/fake-create-next-app/index.mjs');
const network = process.env.BLOCKS_NETWORK_TESTS === '1';

function run(args: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  const fullEnv: Record<string, string | undefined> = { ...process.env, AWS_REGION: 'us-east-2', BLOCKS_CREATE_NEXT_APP_SCRIPT: FAKE_CNA, ...env };
  for (const k of Object.keys(fullEnv)) if (fullEnv[k] === undefined) delete fullEnv[k];
  try {
    return { stdout: execFileSync('node', [CLI_PATH, ...args], { cwd, encoding: 'utf-8', timeout: 180_000, env: fullEnv as NodeJS.ProcessEnv }), stderr: '', exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: err.status ?? 1 };
  }
}

function files(root: string, skip = new Set(['node_modules', '.git'])): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (skip.has(name)) continue;
      if (statSync(p).isDirectory()) walk(p); else out.push(relative(root, p));
    }
  };
  walk(root);
  return out.sort();
}

describe('--host <platform>: a new app', () => {
  it('creates the Next app, the stock platform config and the overlay, and prints the one deploy command', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'greenfield-'));
    try {
      const r = run(['my-app', '--host', PLATFORM_HOST, '--skip-install'], tmp);
      assert.strictEqual(r.exitCode, 0, r.stderr + r.stdout);
      const app = join(tmp, 'my-app');
      assert.strictEqual(readFileSync(join(app, CONFIG_FILE), 'utf-8'), PLATFORM_CREATE_OUTPUT('my-app'),
        `exactly what ${PLATFORM_CLI_COMMAND} create writes for a Next.js app`);
      assert.strictEqual(platformAppConfig('my-app'), PLATFORM_CREATE_OUTPUT('my-app'));
      const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf-8'));
      assert.deepStrictEqual(Object.keys(pkg.devDependencies ?? {}).filter((d) => d.includes(PLATFORM_HOST)), [], 'no Blocks build adapter');
      assert.ok(!existsSync(join(app, 'vendor')), 'nothing vendored');
      assert.ok(existsSync(join(app, 'cdk-blocks', 'index.cdk.ts')));
      const cdkApp = readFileSync(join(app, 'cdk-blocks', 'index.cdk.ts'), 'utf-8');
      assert.doesNotMatch(cdkApp, /new Hosting\(/);
      assert.match(cdkApp, /new ManagedHosting\(blocksStack, 'Hosting'/);
      assert.doesNotMatch(cdkApp, /existingApp/, 'the stack creates a new app');
      assert.ok(!existsSync(join(app, 'cdk-blocks', 'scripts')), 'no deploy script of its own');
      assert.match(readFileSync(join(app, 'next.config.ts'), 'utf-8'), /withBlocks\(nextConfig\)/);
      const config = JSON.parse(readFileSync(join(app, '.cdk-blocks', 'config.json'), 'utf-8'));
      assert.strictEqual(config.region, undefined, 'the Region is in cdk.json only');
      assert.strictEqual(JSON.parse(readFileSync(join(app, 'cdk.json'), 'utf-8')).region, 'us-east-2');
      assert.strictEqual(pkg.scripts.deploy, 'cdk-blocks deploy');
      assert.ok(config.telemetry?.projectId);
      const gitignore = readFileSync(join(app, '.gitignore'), 'utf-8');
      for (const entry of [`${PLATFORM_BUILD_OUTPUT_DIR}/`, 'cdk-blocks/client.js']) assert.ok(gitignore.includes(entry), entry);
      assert.match(r.stdout, new RegExp(`\\n  npm run deploy +# the backend, then the site on ${PLATFORM_NAME}\\n`));
      assert.match(r.stdout, new RegExp(`The first deploy creates the ${PLATFORM_NAME} app "my-app"`));
      assert.strictEqual(r.stdout.match(/# the backend, then the site/g)?.length, 1, 'the command prints once');
      assert.doesNotMatch(r.stdout, new RegExp(`${PLATFORM_CLI_COMMAND} deploy`), 'no second step');
      assert.doesNotMatch(r.stdout, /build adapter/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses a non-empty dir, --template, another host and a bad name, creating nothing', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'greenfield-refuse-'));
    try {
      mkdirSync(join(tmp, 'busy'));
      writeFileSync(join(tmp, 'busy', 'README.md'), 'x');
      const cases: [string[], RegExp, Record<string, string>?][] = [
        [['busy', '--host', PLATFORM_HOST], /busy is not empty \(README\.md\)/],
        [['a1', '--host', PLATFORM_HOST, '--template', 'nextjs'], /can't be combined with --template/],
        [['a3', '--host', 'some-other-host'], new RegExp(`--host some-other-host is not supported\\. Supported: ${PLATFORM_HOST}`)],
        [['x--a', '--host', PLATFORM_HOST], /"x--a" can't be the app name/],
        [['My-App', '--host', PLATFORM_HOST], /"My-App" can't be the app name/],
        [['--host', PLATFORM_HOST], /--host needs the new app directory/],
        // No build adapter on this branch, so no --adapter flag either.
        [['a6', '--host', PLATFORM_HOST, '--adapter', 'x.tgz'], /Unknown option: --adapter/],
      ];
      for (const [args, re] of cases) {
        const r = run(args, tmp);
        assert.strictEqual(r.exitCode, 1, `${args.join(' ')}: ${r.stdout}`);
        assert.match(r.stderr, re, args.join(' '));
      }
      assert.deepStrictEqual(readdirSync(tmp).filter((n) => /^(a\d|x--a|My-App)$/.test(n)), [], 'nothing created');
      assert.deepStrictEqual(readdirSync(join(tmp, 'busy')), ['README.md']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── Path 1 vs path 2 ───────────────────────────────────────────────────────

/** The file the platform CLI's create wrote for a Next.js app in the path-1 runs. */
const PLATFORM_CREATE_OUTPUT = (name: string) => `{
  "name": "${name}",
  "env": {
    "production": {},
    "preview": {}
  },
  "deploy": {
    "install": "npm ci",
    "build": "npx ${PLATFORM_NEXT_ADAPTER_PACKAGE}",
    "output_directory": "${PLATFORM_BUILD_OUTPUT_DIR}"
  }
}
`;

/**
 * Path 1: create-next-app, `${PLATFORM_CLI_COMMAND} create`, then create-blocks-app in the
 * app. ${CONFIG_FILE} stays as `create` wrote it.
 */
function pathOne(parent: string, name: string, env: Record<string, string | undefined>): string {
  const dir = join(parent, name);
  if (!('BLOCKS_CREATE_NEXT_APP_SCRIPT' in env)) {
    execFileSync('node', [FAKE_CNA, name, '--yes', '--use-npm', '--skip-install'], { cwd: parent });
  } else {
    execFileSync('npx', ['--yes', 'create-next-app@latest', name, '--yes', '--use-npm', '--skip-install'], { cwd: parent, stdio: 'pipe' });
  }
  writeFileSync(join(dir, CONFIG_FILE), PLATFORM_CREATE_OUTPUT(name));
  const r = run(['-y', '--skip-install'], dir, env);
  assert.strictEqual(r.exitCode, 0, r.stderr);
  assert.strictEqual(readFileSync(join(dir, CONFIG_FILE), 'utf-8'), PLATFORM_CREATE_OUTPUT(name), `path 1 leaves ${CONFIG_FILE} alone`);
  return dir;
}

/**
 * Differences between the two paths that are expected, so the diff ignores them:
 * - .cdk-blocks/config.json `stackId` and `telemetry.projectId`: random per app.
 * - cdk-blocks/index.cdk.ts: path 1's app exists already, so its stack has `existingApp: true`.
 * - package-lock.json, node_modules/, .git/: install and git state, not app files.
 */
const ALLOWED = ['.cdk-blocks/config.json: stackId', '.cdk-blocks/config.json: telemetry.projectId', 'cdk-blocks/index.cdk.ts: existingApp: true (only for an app that exists already)', 'package-lock.json', 'node_modules/', '.git/'];

function normalized(dir: string, file: string): string {
  const text = readFileSync(join(dir, file), 'utf-8');
  if (file === '.cdk-blocks/config.json') {
    const c = JSON.parse(text);
    return JSON.stringify({ ...c, stackId: '<id>', telemetry: { ...c.telemetry, projectId: '<id>' } });
  }
  // Path 2 is a new app; give it path 1's line to compare the rest.
  if (file === 'cdk-blocks/index.cdk.ts' && !text.includes('existingApp')) return withExistingApp(text);
  return text;
}

function comparePaths(env: Record<string, string | undefined>) {
  const tmp = mkdtempSync(join(tmpdir(), 'paths-'));
  try {
    mkdirSync(join(tmp, 'one'));
    mkdirSync(join(tmp, 'two'));
    const one = pathOne(join(tmp, 'one'), 'my-app', env);
    const r = run(['my-app', '--host', PLATFORM_HOST, '--skip-install'], join(tmp, 'two'), env);
    assert.strictEqual(r.exitCode, 0, r.stderr + r.stdout);
    const two = join(tmp, 'two', 'my-app');
    const skip = new Set(['node_modules', '.git', 'package-lock.json']);
    assert.deepStrictEqual(files(two, skip), files(one, skip), 'same files');
    for (const f of files(one, skip)) {
      if (f.endsWith('.tgz') || f.endsWith('.ico')) {
        assert.ok(readFileSync(join(one, f)).equals(readFileSync(join(two, f))), f);
      } else {
        assert.strictEqual(normalized(two, f), normalized(one, f), f);
      }
    }
    assert.notStrictEqual(JSON.parse(readFileSync(join(two, '.cdk-blocks', 'config.json'), 'utf-8')).stackId,
      JSON.parse(readFileSync(join(one, '.cdk-blocks', 'config.json'), 'utf-8')).stackId, 'stack ids are per app');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('--host <platform> matches adding Blocks to a platform Next.js app by hand', () => {
  it(`same files and contents, except: ${ALLOWED.join('; ')}`, () => {
    comparePaths({});
  });

  it('same with the real create-next-app', { skip: !network && 'set BLOCKS_NETWORK_TESTS=1' }, () => {
    comparePaths({ BLOCKS_CREATE_NEXT_APP_SCRIPT: undefined });
  });
});

describe('--host <platform> under npx', () => {
  it('the nested npx does not inherit the outer npx package', () => {
    const env = nestedNpxEnv({ npm_config_package: '/x/create-blocks-app.tgz', npm_command: 'exec', npm_config_registry: 'https://registry.npmjs.org/', PATH: '/bin' });
    assert.deepStrictEqual(env, { npm_config_registry: 'https://registry.npmjs.org/', PATH: '/bin' });
  });

  it('a failing create-next-app exits 1 with what failed', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'greenfield-fail-'));
    try {
      const bad = join(tmp, 'bad-cna.mjs');
      writeFileSync(bad, 'process.exit(3);\n');
      const r = run(['my-app', '--host', PLATFORM_HOST, '--skip-install'], tmp, { BLOCKS_CREATE_NEXT_APP_SCRIPT: bad });
      assert.strictEqual(r.exitCode, 1);
      assert.match(r.stderr, /Could not create the Next\.js app/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('--host <platform> on Windows', () => {
  it('starts npx through cmd.exe with quoted arguments, and directly elsewhere', async () => {
    const { npxCommand } = await import('./greenfield.js');
    assert.deepStrictEqual(npxCommand(['--yes', 'create-next-app@latest', 'my-app'], 'linux'), { command: 'npx', args: ['--yes', 'create-next-app@latest', 'my-app'], shell: false });
    assert.deepStrictEqual(npxCommand(['--yes', 'create-next-app@latest', 'my app'], 'win32'), { command: 'npx --yes create-next-app@latest "my app"', args: [], shell: true });
    assert.throws(() => npxCommand(['%x%'], 'win32'), /safely/);
  });
});

describe('--host <platform> and the AWS Region', () => {
  it('stops before creating anything when the AWS CLI has no Region', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'greenfield-noregion-'));
    try {
      const env = { AWS_REGION: '', AWS_DEFAULT_REGION: '', AWS_PROFILE: '', AWS_CONFIG_FILE: join(tmp, 'none'), AWS_SHARED_CREDENTIALS_FILE: join(tmp, 'none'), PATH: `${tmp}:${dirname(process.execPath)}` };
      const r = run(['my-app', '--host', PLATFORM_HOST, '--skip-install'], tmp, env);
      assert.strictEqual(r.exitCode, 1);
      assert.match(r.stderr, /No AWS Region is set for the AWS CLI/);
      assert.ok(!existsSync(join(tmp, 'my-app')), 'no app created');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
