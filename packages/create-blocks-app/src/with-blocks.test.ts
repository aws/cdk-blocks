// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting/cdk-blocks');
const wb = await import(pathToFileURL(join(TEMPLATE, 'with-blocks.mjs')).href);

const API = 'https://abc123defg.execute-api.us-east-2.amazonaws.com/prod/cdk-blocks/api';
const BASE = 'https://abc123defg.execute-api.us-east-2.amazonaws.com/prod';
const VARS = ['BLOCKS_API_URL', 'NEXT_PUBLIC_BLOCKS_API_URL'];
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));

type Rewrite = { source: string; destination: string; basePath?: false };
type Config = {
  env: Record<string, string>;
  turbopack: { root: string };
  compiler?: { define: Record<string, string>; defineServer: Record<string, string> };
  rewrites?: () => Promise<unknown>;
  [key: string]: unknown;
};

const roots: string[] = [];
function tmpRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'with-blocks-'));
  roots.push(dir);
  return dir;
}

function setEnv(vars: Record<string, string | undefined>) {
  for (const k of VARS) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
}

/** The config withBlocks() gives `next dev` (no build check). */
const devConfig = (config: Record<string, unknown>, options?: { sameOrigin: boolean }): Promise<Config> =>
  wb.withBlocks(config, options)('phase-development-server', { defaultConfig: {} });

afterEach(() => {
  setEnv(saved);
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('withBlocks: rewrite target', () => {
  it('keeps the API Gateway stage and drops /cdk-blocks/api', () => {
    assert.strictEqual(wb.apiRewriteBase(API), BASE);
    assert.strictEqual(wb.apiRewriteBase(`${API}/`), BASE);
    assert.strictEqual(wb.apiRewriteBase('https://api.example.com/cdk-blocks/api'), 'https://api.example.com');
  });

  it('has no target for a missing, token, relative or non-Blocks URL', () => {
    for (const url of [undefined, '', '${Token[TOKEN.123]}/cdk-blocks/api', '/cdk-blocks/api', 'https://x.example/api', `${API}?x=1`, 'ftp://x/cdk-blocks/api', 'not a url']) {
      assert.strictEqual(wb.apiRewriteBase(url), undefined, String(url));
    }
  });
});

describe('withBlocks: same origin (deployed API URL in the build)', () => {
  it('rewrites /cdk-blocks/* to the API, before files', async () => {
    setEnv({ BLOCKS_API_URL: API });
    const config = await devConfig({ turbopack: { root: tmpRoot() } });
    assert.deepStrictEqual(await config.rewrites!(), {
      beforeFiles: [{ source: '/cdk-blocks/:path*', destination: `${BASE}/cdk-blocks/:path*`, basePath: false }],
      afterFiles: [],
      fallback: [],
    });
  });

  it('gives the browser the relative RPC path and the server the absolute URL', async () => {
    setEnv({ BLOCKS_API_URL: API });
    const config = await devConfig({ turbopack: { root: tmpRoot() } });
    assert.strictEqual(config.env?.BLOCKS_API_URL, undefined, 'env would inline one value into both bundles');
    assert.deepStrictEqual(JSON.parse(config.compiler!.define['process.env.BLOCKS_CONFIG']), { apiUrl: '/cdk-blocks/api' });
    assert.strictEqual(config.compiler!.defineServer['process.env.BLOCKS_API_URL'], API);
    assert.ok(!('process.env.BLOCKS_API_URL' in config.compiler!.define), 'Next throws if define and defineServer share a key');
  });

  it('keeps the app\'s own rewrites and defines, after ours', async () => {
    setEnv({ BLOCKS_API_URL: API });
    const ours: Rewrite = { source: '/cdk-blocks/:path*', destination: `${BASE}/cdk-blocks/:path*`, basePath: false };
    const mine: Rewrite = { source: '/old', destination: '/new' };
    const arr = await devConfig({ turbopack: { root: tmpRoot() }, rewrites: async () => [mine], compiler: { define: { X: 'y' }, defineServer: { S: 't' } } });
    assert.deepStrictEqual(await arr.rewrites!(), { beforeFiles: [ours], afterFiles: [mine], fallback: [] });
    assert.strictEqual(arr.compiler!.define.X, 'y');
    assert.strictEqual(arr.compiler!.defineServer.S, 't');
    const obj = await devConfig({ turbopack: { root: tmpRoot() }, rewrites: async () => ({ beforeFiles: [mine], fallback: [mine] }) });
    assert.deepStrictEqual(await obj.rewrites!(), { beforeFiles: [ours, mine], fallback: [mine] });
  });
});

describe('withBlocks: no same-origin rewrite', () => {
  it('under Blocks Hosting (CDK token) adds no rewrite and inlines nothing', async () => {
    setEnv({ BLOCKS_API_URL: '${Token[TOKEN.1228]}' });
    const config = await devConfig({ turbopack: { root: tmpRoot() } });
    assert.strictEqual(config.rewrites, undefined);
    assert.deepStrictEqual(config.env, {});
    assert.strictEqual(config.compiler, undefined);
  });

  it('without an API URL (local dev) changes only the Turbopack root', async () => {
    setEnv({});
    const root = tmpRoot();
    assert.deepStrictEqual(await devConfig({ reactStrictMode: true, turbopack: { root } }), { reactStrictMode: true, env: {}, turbopack: { root } });
  });

  it('sameOrigin: false inlines the absolute URL into every bundle (cross-origin)', async () => {
    setEnv({ BLOCKS_API_URL: API });
    const config = await devConfig({ turbopack: { root: tmpRoot() } }, { sameOrigin: false });
    assert.strictEqual(config.rewrites, undefined);
    assert.strictEqual(config.env.BLOCKS_API_URL, API);
  });
});
