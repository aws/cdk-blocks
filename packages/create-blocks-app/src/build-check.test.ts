// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting/cdk-blocks');
type Config = { env: Record<string, string>; turbopack: { root: string } };
const withBlocks = await import(pathToFileURL(join(TEMPLATE, 'with-blocks.mjs')).href);
const hashing = await import(pathToFileURL(join(TEMPLATE, 'backend-hash.mjs')).href);

const API = 'https://abc123.execute-api.us-east-2.amazonaws.com/prod/cdk-blocks/api';
/** BLOCKS_BACKEND_HASH as `npm run deploy` sets it for this backend, URL and environment. */
const stored = (root: string, env?: string, url = API) => hashing.deployedHash(hashing.backendHash(root), url, env);

/** A project with an cdk-blocks/ backend. */
function project(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'platform-build-check-'));
  const all = { 'cdk-blocks/index.ts': 'export const a = 1;\n', ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Runs `fn` with process.env replaced by `env`. */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith('BLOCKS_') || k === 'NEXT_PUBLIC_BLOCKS_API_URL') delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

describe('backend hash', () => {
  it('changes with the backend source and the locked @aws-cdk-blocks versions, nothing else', () => {
    const p = project();
    try {
      const base = hashing.backendHash(p.root);
      assert.match(base, /^[0-9a-f]{16}$/);
      writeFileSync(join(p.root, 'cdk-blocks', 'client.js'), 'generated');
      mkdirSync(join(p.root, 'cdk-blocks', 'baselines'));
      writeFileSync(join(p.root, 'cdk-blocks', 'baselines', 'auth.json'), '{}');
      mkdirSync(join(p.root, 'cdk-blocks', 'scripts'));
      writeFileSync(join(p.root, 'cdk-blocks', 'scripts', 'deploy.ts'), '//');
      writeFileSync(join(p.root, 'cdk-blocks', 'with-blocks.mjs'), '//');
      writeFileSync(join(p.root, 'app.tsx'), 'frontend');
      assert.strictEqual(hashing.backendHash(p.root), base, 'generated files, scripts, baselines and the frontend do not count');

      writeFileSync(join(p.root, 'cdk-blocks', 'index.ts'), 'export const a = 1;\r\n');
      assert.strictEqual(hashing.backendHash(p.root), base, 'CRLF and LF hash the same');

      writeFileSync(join(p.root, 'cdk-blocks', 'index.ts'), 'export const a = 2;\n');
      const changed = hashing.backendHash(p.root);
      assert.notStrictEqual(changed, base);

      const lock = (version: string) =>
        JSON.stringify({ packages: { '': {}, 'node_modules/aws-cdk-blocks': { version, integrity: 'sha512-x' }, 'node_modules/next': { version: '16.0.0' } } });
      writeFileSync(join(p.root, 'package-lock.json'), lock('0.9.0'));
      const locked = hashing.backendHash(p.root);
      assert.notStrictEqual(locked, changed);
      writeFileSync(join(p.root, 'package-lock.json'), lock('0.9.1'));
      assert.notStrictEqual(hashing.backendHash(p.root), locked, 'a new @aws-cdk-blocks version is a backend change');
    } finally {
      p.done();
    }
  });
});

describe('withBlocks() build check', () => {
  const run = async (env: Record<string, string>, root: string, phase = withBlocks.PHASE_PRODUCTION_BUILD) =>
    withEnv(env, (): Promise<Config> => withBlocks.withBlocks({ turbopack: { root } }, { sameOrigin: false })(phase, { defaultConfig: {} }));

  it('is a phase function that wraps an object or a function config', async () => {
    const p = project();
    try {
      const fromObject = await run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: stored(p.root) }, p.root);
      assert.strictEqual(fromObject.env.BLOCKS_API_URL, API);
      assert.strictEqual(fromObject.turbopack.root, p.root);
      const fn = withBlocks.withBlocks((phase: string) => ({ env: { PHASE: phase }, turbopack: { root: p.root } }), { sameOrigin: false });
      const fromFunction = await withEnv({ BLOCKS_API_URL: API }, (): Promise<Config> => fn('phase-development-server', { defaultConfig: {} }));
      assert.deepStrictEqual(fromFunction.env, { PHASE: 'phase-development-server', BLOCKS_API_URL: API });
    } finally {
      p.done();
    }
  });

  it('passes a production build whose backend matches the deployed hash', async () => {
    const p = project();
    try {
      const env = { BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: stored(p.root, 'production'), BLOCKS_PLATFORM_ENV: 'production' };
      await run(env, p.root);
    } finally {
      p.done();
    }
  });

  it('fails a production build with no BLOCKS_API_URL, in every environment, unless set to warn', async () => {
    const p = project();
    try {
      await assert.rejects(run({}, p.root), /BLOCKS_API_URL is not set.*Run `npm run deploy` for this environment first.*var download --env <env>/s);
      await assert.rejects(run({ BLOCKS_PLATFORM_ENV: 'preview' }, p.root), /BLOCKS_API_URL is not set/);
      await run({ BLOCKS_BACKEND_CHECK: 'warn' }, p.root);
    } finally {
      p.done();
    }
  });

  it('a changed backend fails on production and warns elsewhere by default', async () => {
    const p = project();
    try {
      const prod = stored(p.root, 'production');
      const preview = stored(p.root, 'preview');
      writeFileSync(join(p.root, 'cdk-blocks', 'index.ts'), 'export const a = 2; // not deployed\n');
      await assert.rejects(
        run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: prod, BLOCKS_PLATFORM_ENV: 'production' }, p.root),
        /The backend changed since it was deployed; run `npm run deploy`.*Set BLOCKS_BACKEND_CHECK=warn/s,
      );
      await run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: preview, BLOCKS_PLATFORM_ENV: 'preview' }, p.root);
      await assert.rejects(run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: preview, BLOCKS_PLATFORM_ENV: 'preview', BLOCKS_BACKEND_CHECK: 'fail' }, p.root), /backend changed/);
      await run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: prod, BLOCKS_PLATFORM_ENV: 'production', BLOCKS_BACKEND_CHECK: 'warn' }, p.root);
    } finally {
      p.done();
    }
  });

  it("fails a build that mixes one environment's URL with another's hash", async () => {
    const p = project();
    try {
      // For example a stale BLOCKS_API_URL exported in CI next to a downloaded .env.
      const env = { BLOCKS_API_URL: 'https://other.execute-api.us-east-2.amazonaws.com/prod/cdk-blocks/api', BLOCKS_BACKEND_HASH: stored(p.root, 'production'), BLOCKS_PLATFORM_ENV: 'production' };
      await assert.rejects(run(env, p.root), /BLOCKS_API_URL \(https:\/\/other\..*is not what `npm run deploy` set/);
      await assert.rejects(run({ ...env, BLOCKS_API_URL: API, BLOCKS_PLATFORM_ENV: 'staging', BLOCKS_BACKEND_CHECK: 'fail' }, p.root), /BLOCKS_PLATFORM_ENV \(staging\)/);
    } finally {
      p.done();
    }
  });

  it('fails a build whose variables are not for the environment BLOCKS_EXPECT_ENV names', async () => {
    const p = project();
    try {
      const preview = { BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: stored(p.root, 'preview'), BLOCKS_PLATFORM_ENV: 'preview' };
      await run(preview, p.root);
      await assert.rejects(run({ ...preview, BLOCKS_EXPECT_ENV: 'production' }, p.root), /BLOCKS_EXPECT_ENV is production, but the build has the variables of BLOCKS_PLATFORM_ENV=preview/);
      await assert.rejects(run({ ...preview, BLOCKS_EXPECT_ENV: 'production', BLOCKS_BACKEND_CHECK: 'warn' }, p.root), /BLOCKS_EXPECT_ENV/, 'warn does not cover a wrong environment');
      await assert.rejects(run({ ...preview, BLOCKS_EXPECT_ENV: 'production' }, p.root), (err: Error) => !/build anyway/.test(err.message), 'no build-anyway hint for a wrong environment');
      await run({ ...preview, BLOCKS_EXPECT_ENV: 'preview' }, p.root);
    } finally {
      p.done();
    }
  });

  it('names the environment it builds for: a warning outside production, a log line on production', async () => {
    const p = project();
    const seen: { warn: string[]; log: string[] } = { warn: [], log: [] };
    const [warn, log] = [console.warn, console.log];
    console.warn = (m: unknown) => { seen.warn.push(String(m)); };
    console.log = (m: unknown) => { seen.log.push(String(m)); };
    try {
      await run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: stored(p.root, 'preview'), BLOCKS_PLATFORM_ENV: 'preview' }, p.root);
      await run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_HASH: stored(p.root, 'production'), BLOCKS_PLATFORM_ENV: 'production' }, p.root);
    } finally {
      [console.warn, console.log] = [warn, log];
      p.done();
    }
    assert.ok(seen.warn.some((l) => /Building for BLOCKS_PLATFORM_ENV=preview/.test(l)), seen.warn.join('\n'));
    assert.ok(!seen.warn.some((l) => /BLOCKS_PLATFORM_ENV=production/.test(l)));
    assert.ok(seen.log.some((l) => /Building for BLOCKS_PLATFORM_ENV=production/.test(l)));
  });

  it('a backend deployed without a hash fails on production', async () => {
    const p = project();
    try {
      await assert.rejects(run({ BLOCKS_API_URL: API, BLOCKS_PLATFORM_ENV: 'production' }, p.root), /BLOCKS_BACKEND_HASH is not set/);
    } finally {
      p.done();
    }
  });

  it('runs only in next build, skips the Blocks Hosting token, and refuses an unknown mode', async () => {
    const p = project();
    try {
      await run({}, p.root, 'phase-development-server');
      await run({}, p.root, 'phase-production-server');
      await run({ BLOCKS_API_URL: '${Token[TOKEN.12]}' }, p.root);
      await assert.rejects(run({ BLOCKS_API_URL: API, BLOCKS_BACKEND_CHECK: 'off' }, p.root), /must be "fail" or "warn"/);
    } finally {
      p.done();
    }
  });
});
