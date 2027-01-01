// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Folders that hold both files of the build and URLs the server renders: a
 * file comes from S3, anything else reaches the server. The generated edge
 * functions run against the store the KvKeys handler writes, deploy by deploy.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { S3Client } from '@aws-sdk/client-s3';
import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import type { DeployManifest } from '../manifest/types.js';
import { buildHostingPlan } from '../plan/hosting-plan.js';
import { generateAlbAssetProxyCode } from './alb_asset_proxy.js';
import { generateApiGwAssetProxyCode } from './apigw_asset_proxy.js';
import { cloudFrontEdgeDoor } from './cloudfront_edge_door.js';
import { buildFrontDoor } from './custom_door.js';
import { buildDoorInput } from './door_input.js';
import { HostingConstruct, type HostingConstructProps } from './hosting_construct.js';
import { handler as kvKeysHandler } from './kv_keys_handler.js';
import { buildKvsEntries, generateKvsRouterRequestCode, renderKvsEntries } from './kvs_router.js';

const FILES = [
  '/_nuxt/app.js',
  '/blog/index.html',
  '/blog/first/index.html',
  '/blog/v1.2/index.html',
  '/blog/cover.png',
  '/blog/NOTICE',
  '/blog/c++.txt',
];

const manifest = (over: Partial<DeployManifest> = {}): DeployManifest => ({
  version: 1,
  compute: { default: { type: 'handler', bundle: '/b', handler: 'index.handler', placement: 'regional' } },
  staticAssets: { directory: '/assets' },
  routes: [
    { pattern: '/_nuxt/*', target: 'static' },
    { pattern: '/blog', target: 'static', fallback: 'default' },
    { pattern: '/blog/*', target: 'static', fallback: 'default' },
    { pattern: '/*', target: 'default' },
  ],
  ...over,
});

const entriesFor = (buildId: string, files = FILES, over: Partial<DeployManifest> = {}) =>
  buildKvsEntries({ manifest: manifest(over), buildId, hasServer: true, hasImage: false, skewEnabled: true, files });

type EdgeRequest = { method?: string; pin?: string; query?: Record<string, { value: string }> };
type EdgeHandler = (event: unknown) => unknown;

/** Run a generated viewer-request function: where the request goes, as `s3 <key>`, `server <uri>` or a status. */
const ask = async (code: string, get: (key: string) => string, uri: string, { method = 'GET', pin, query = {} }: EdgeRequest = {}): Promise<string> => {
  let origin: string | undefined;
  const cf = { kvs: () => ({ get: async (key: string) => get(key) }), selectRequestOriginById: (id: string) => { origin = id; } };
  const body = code.replace(/^import .*\n/gm, '');
  const handler = new Function('cf', 'crypto', `${body}\nreturn handler;`)(cf, { createHash }) as EdgeHandler;
  const request = { method, uri, querystring: query, headers: { host: { value: 'example.com' } }, cookies: pin ? { __dpl: { value: pin } } : {} };
  const out = (await handler({ request, viewer: { ip: '192.0.2.1' } })) as { statusCode?: number; uri: string };
  if (out.statusCode) return String(out.statusCode);
  if (origin !== 'blocks-s3') assert.deepEqual((out as { querystring?: unknown }).querystring, query);
  return `${origin === 'blocks-s3' ? 's3' : 'server'} ${out.uri}`;
};

/** A client navigation of SvelteKit to a server page (`/blog`) whose folder has a prerendered page. */
const DATA_REQUEST = '/blog/__data.json';
const DATA_QUERY = { 'x-sveltekit-invalidated': '01' };

const ROUTER = generateKvsRouterRequestCode({ serverFallback: true });
const reading = (store: Record<string, string>) => (key: string) => {
  const value = store[key];
  if (value === undefined) throw new Error('KeyNotFound');
  return value;
};

describe('CloudFront router: a static folder with a server fallback', () => {
  const get = reading(entriesFor('b1'));

  it('is code CloudFront can run', () => {
    assertNoAwaitInArguments(ROUTER);
  });

  it('serves the files of the build from S3 and sends the rest to the server', async () => {
    assert.equal(await ask(ROUTER, get, '/blog'), 's3 /builds/b1/blog/index.html');
    assert.equal(await ask(ROUTER, get, '/blog/first/'), 's3 /builds/b1/blog/first/index.html');
    assert.equal(await ask(ROUTER, get, '/blog/cover.png'), 's3 /builds/b1/blog/cover.png');
    assert.equal(await ask(ROUTER, get, '/blog/on-demand/'), 'server /blog/on-demand/');
    assert.equal(await ask(ROUTER, get, '/blog/%zz'), 'server /blog/%zz');
    assert.equal(await ask(ROUTER, get, '/blog//cover.png'), 'server /blog//cover.png');
    const query = { 'x-sveltekit-invalidated': { value: '01' } };
    assert.equal(await ask(ROUTER, get, DATA_REQUEST), `server ${DATA_REQUEST}`);
    assert.equal(await ask(ROUTER, get, DATA_REQUEST, { query }), `server ${DATA_REQUEST}`);
  });

  it('sends every method but GET and HEAD to the server, also for a file', async () => {
    assert.equal(await ask(ROUTER, get, '/blog/first', { method: 'HEAD' }), 's3 /builds/b1/blog/first/index.html');
    assert.equal(await ask(ROUTER, get, '/blog/first', { method: 'POST' }), 'server /blog/first');
  });

  it('never hands the server a file of the build under another spelling', async () => {
    // A server can know a file by its build without having a copy: Nitro then
    // promises the file's length, sends another body, and the function fails.
    for (const uri of ['/blog/NOTICE', '/blog/NOTICE/', '/blog/cover.png/', '/blog/cover%2Epng', '/blog/v1.2', '/blog/v1.2/', '/blog/v1.2/index.html/', '/blog/c++.txt']) {
      assert.match(await ask(ROUTER, get, uri), /^s3 \/builds\/b1\/blog\/(NOTICE|cover\.png|v1\.2\/index\.html|c%2B%2B\.txt)$/, uri);
      assert.match(await ask(ROUTER, get, uri, { method: 'HEAD' }), /^s3 /, uri);
    }
  });

  it('keeps a missing hashed asset away from the server', async () => {
    assert.equal(await ask(ROUTER, get, '/_nuxt/gone.js'), 's3 /builds/b1/_nuxt/gone.js');
  });

  it('matches a file name as S3 decodes the URL, under a basePath too', async () => {
    const files = ['/blog/a b.txt', '/blog/c++.txt', '/blog/100%.txt', '/blog/été/index.html'];
    const store = reading(entriesFor('b1', files, { basePath: '/app' }));
    // S3 reads a bare `+` as a space, so the router always sends `%2B`.
    for (const [uri, key] of [
      ['/a%20b.txt', '/a%20b.txt'],
      ['/c%2B%2B.txt', '/c%2B%2B.txt'],
      ['/c++.txt', '/c%2B%2B.txt'],
      ['/100%25.txt', '/100%25.txt'],
      ['/100%.txt', '/100%25.txt'],
      ['/%C3%A9t%C3%A9', '/%C3%A9t%C3%A9/index.html'],
      ['/%C3%A9t%C3%A9/index%2Ehtml', '/%C3%A9t%C3%A9/index.html'],
    ]) {
      assert.equal(await ask(ROUTER, store, `/app/blog${uri}`), `s3 /builds/b1/blog${key}`, uri);
    }
    assert.equal(await ask(ROUTER, store, '/app/blog/a+b.txt'), 'server /app/blog/a+b.txt');
  });

  it('lists the prerendered home page, with and without a base path', async () => {
    for (const basePath of [undefined, '/app', '/a/b', '/%C3%BCber']) {
      const base = basePath ?? '';
      const routes = [
        { pattern: '/', target: 'static', fallback: 'default' },
        { pattern: '/*', target: 'default' },
      ];
      const store = reading(entriesFor('b1', ['/index.html'], { basePath, routes }));
      assert.equal(await ask(ROUTER, store, `${base}/`), 's3 /builds/b1/index.html', basePath);
      assert.equal(await ask(ROUTER, store, `${base}/`, { method: 'POST' }), `server ${base}/`);
      assert.equal(await ask(ROUTER, store, `${base}/live`), `server ${base}/live`);
    }
  });

  it('lists the files of a folder and of a file whose pattern is percent-encoded', async () => {
    const fallback = 'default';
    const store = reading(entriesFor('b1', ['/über/index.html', '/über/_payload.json', '/100% a.txt'], {
      basePath: '/app',
      routes: [
        { pattern: '/%C3%BCber/*', target: 'static', fallback },
        { pattern: '/100%25%20a.txt', target: 'static', fallback },
        { pattern: '/*', target: 'default' },
      ],
    }));
    assert.equal(await ask(ROUTER, store, '/app/%C3%BCber/'), 's3 /builds/b1/%C3%BCber/index.html');
    assert.equal(await ask(ROUTER, store, '/app/%C3%BCber/_payload.json'), 's3 /builds/b1/%C3%BCber/_payload.json');
    assert.equal(await ask(ROUTER, store, '/app/100%25%20a.txt'), 's3 /builds/b1/100%25%20a.txt');
    assert.equal(await ask(ROUTER, store, '/app/%C3%BCber/live'), 'server /app/%C3%BCber/live');
  });

  it('serves the folder from S3, and never fails, when the store cannot be read', async () => {
    const store = entriesFor('b1');
    const failing = (broken: (key: string) => boolean) => (key: string) => {
      if (broken(key)) throw new Error('KVS unavailable');
      return reading(store)(key);
    };
    const lists = failing((key) => key.startsWith('f:'));
    assert.equal(await ask(ROUTER, lists, '/blog/first'), 's3 /builds/b1/blog/first/index.html');
    assert.equal(await ask(ROUTER, lists, '/blog/on-demand'), 's3 /builds/b1/blog/on-demand/index.html');
    assert.equal(await ask(ROUTER, lists, '/blog/cover.png', { pin: 'b0' }), 's3 /builds/b0/blog/cover.png');
    const corrupt = (key: string) => (key.startsWith('f:') ? '{' : reading(store)(key));
    assert.equal(await ask(ROUTER, corrupt, '/blog/first'), 's3 /builds/b1/blog/first/index.html');
  });

  it('finds each of 5,000 files and none of 5,000 other URLs, in values under 1 KB', async () => {
    const files = Array.from({ length: 5000 }, (_, i) => `/blog/post-${i}/index.html`);
    const store = entriesFor('b1', files);
    for (const value of Object.values(store)) assert.ok(Buffer.byteLength(value) <= 1024);
    for (let i = 0; i < files.length; i++) {
      assert.match(await ask(ROUTER, reading(store), `/blog/post-${i}`), /^s3 /);
      assert.match(await ask(ROUTER, reading(store), `/blog/other-${i}`), /^server /);
    }
  });

  it('over the list limit, keeps a folder and the row of its own URL together', async () => {
    const fallback = 'default';
    const plan = buildHostingPlan({
      manifest: manifest({
        routes: [
          // Both rows, as the Nuxt and SvelteKit adapters emit them for a page.
          { pattern: '/manual', target: 'static', fallback },
          { pattern: '/manual/*', target: 'static', fallback },
          { pattern: '/blog/*', target: 'static', fallback },
          { pattern: '/*', target: 'default' },
        ],
      }),
      buildId: 'b1',
      hasServer: true,
      hasImage: false,
    });
    const files = [...FILES, '/manual/index.html', ...Array.from({ length: 13_000 }, (_, i) => `/manual/${i}.html`)];
    const named: string[] = [];
    const get = reading(renderKvsEntries(plan, { files, onStaticOnly: (patterns) => named.push(...patterns) }));
    assert.deepEqual(named.sort(), ['/manual', '/manual/*']);
    assert.equal(await ask(ROUTER, get, '/manual'), 's3 /builds/b1/manual/index.html');
    assert.equal(await ask(ROUTER, get, '/manual/'), 's3 /builds/b1/manual/index.html');
    assert.equal(await ask(ROUTER, get, '/manual/7.html', { method: 'POST' }), 's3 /builds/b1/manual/7.html');
  });

  it('over the list limit, keeps only the largest folder static and names it', async () => {
    const plan = buildHostingPlan({
      manifest: manifest({
        routes: [
          { pattern: '/big/*', target: 'static', fallback: 'default' },
          { pattern: '/blog/*', target: 'static', fallback: 'default' },
          { pattern: '/*', target: 'default' },
        ],
      }),
      buildId: 'b1',
      hasServer: true,
      hasImage: false,
    });
    const files = [...FILES, ...Array.from({ length: 13_000 }, (_, i) => `/big/${i}/index.html`)];
    const named: string[] = [];
    const store = renderKvsEntries(plan, { files, onStaticOnly: (patterns) => named.push(...patterns) });
    assert.deepEqual(named, ['/big/*']);
    assert.equal(await ask(ROUTER, reading(store), '/big/on-demand'), 's3 /builds/b1/big/on-demand/index.html');
    assert.equal(await ask(ROUTER, reading(store), '/blog/on-demand'), 'server /blog/on-demand');
  });
});

/** Fails for an `await` inside parentheses: CloudFront's runtime refuses one in call arguments, and Node.js accepts it. */
const assertNoAwaitInArguments = (code: string): void => {
  for (const { index } of code.matchAll(/\bawait\b/g)) {
    const statement = code.slice(0, index).split(/[;{}\n]/).pop() ?? '';
    const depth = [...statement].reduce((n, c) => n + (c === '(' ? 1 : c === ')' ? -1 : 0), 0);
    assert.equal(depth, 0, `${statement}await`);
  }
};

describe('deploys and rollbacks of the file lists', () => {
  let store: Record<string, string>;
  let deployed: Record<string, string> | undefined;
  let listFails: boolean;
  let onBatch: (() => Promise<void>) | undefined;

  beforeEach(() => {
    store = {};
    deployed = undefined;
    listFails = false;
    onBatch = undefined;
    mock.method(S3Client.prototype, 'send', async () => ({}));
    mock.method(
      CloudFrontKeyValueStoreClient.prototype,
      'send',
      async (cmd: { constructor: { name: string }; input: { Puts?: { Key: string; Value: string }[]; Deletes?: { Key: string }[]; NextToken?: string } }) => {
        if (cmd.constructor.name === 'DescribeKeyValueStoreCommand') return { ETag: 'e' };
        if (cmd.constructor.name === 'ListKeysCommand') {
          if (listFails) throw new Error('AccessDenied');
          const keys = Object.keys(store).sort();
          const from = Number(cmd.input.NextToken ?? 0);
          return {
            Items: keys.slice(from, from + 2).map((Key) => ({ Key, Value: store[Key] })),
            NextToken: from + 2 < keys.length ? String(from + 2) : undefined,
          };
        }
        for (const { Key, Value } of cmd.input.Puts ?? []) store[Key] = Value;
        for (const { Key } of cmd.input.Deletes ?? []) delete store[Key];
        await onBatch?.();
        return {};
      },
    );
  });
  afterEach(() => mock.restoreAll());

  const deploy = async (entries: Record<string, string>) => {
    await kvKeysHandler({
      RequestType: deployed ? 'Update' : 'Create',
      ResourceProperties: { KvsArn: 'arn:kvs/s', Entries: JSON.stringify(entries) },
      ...(deployed ? { OldResourceProperties: { Entries: JSON.stringify(deployed) } } : {}),
    });
    deployed = entries;
  };
  const get = (key: string) => reading(store)(key);
  const lists = () => [...new Set(Object.keys(store).filter((k) => k.startsWith('f:')).map((k) => k.split(':')[1]))].sort();

  it('A, B, C: a visitor pinned to A keeps A, one pinned to B gets what B had', async () => {
    await deploy(entriesFor('A', [...FILES, '/blog/only-a.png']));
    await deploy(entriesFor('B', [...FILES, '/blog/only-b.png']));
    await deploy(entriesFor('C', [...FILES, '/blog/only-c.png']));
    assert.deepEqual(lists(), ['B', 'C']);

    // Pages come from the current build whatever the pin, so its on-demand siblings work.
    assert.equal(await ask(ROUTER, get, '/blog/first', { pin: 'A' }), 's3 /builds/C/blog/first/index.html');
    assert.equal(await ask(ROUTER, get, '/blog/on-demand', { pin: 'A' }), 'server /blog/on-demand');
    assert.equal(await ask(ROUTER, get, '/_nuxt/app.js', { pin: 'A' }), 's3 /builds/A/_nuxt/app.js');
    assert.equal(await ask(ROUTER, get, '/blog/only-a.png', { pin: 'A' }), 's3 /builds/A/blog/only-a.png');

    assert.equal(await ask(ROUTER, get, '/blog/only-b.png', { pin: 'B' }), 's3 /builds/B/blog/only-b.png');
    assert.equal(await ask(ROUTER, get, '/blog/only-c.png', { pin: 'B' }), 'server /blog/only-c.png');
    assert.equal(await ask(ROUTER, get, '/blog/only-b.png'), 'server /blog/only-b.png');
  });

  it('keeps a pin to a build that was deployed without a list', async () => {
    const before = Object.fromEntries(Object.entries(entriesFor('old')).filter(([key]) => !key.startsWith('f:')));
    await deploy(before);
    await deploy(entriesFor('new'));
    assert.equal(await ask(ROUTER, get, '/blog/cover.png', { pin: 'old' }), 's3 /builds/old/blog/cover.png');
    assert.equal(await ask(ROUTER, get, '/_nuxt/app.js', { pin: 'old' }), 's3 /builds/old/_nuxt/app.js');
    assert.equal(await ask(ROUTER, get, '/blog/on-demand', { pin: 'old' }), 'server /blog/on-demand');
    // CloudFormation rolls back with the old and the new properties swapped.
    await deploy(before);
    assert.deepEqual(store, before);
  });

  it('a rollback restores the meta, the routes and the list of the old build', async () => {
    const old = entriesFor('A');
    await deploy(old);
    await deploy(entriesFor('B', [...FILES, '/blog/only-b.png'], { basePath: '/app' }));
    await deploy(old);
    for (const [key, value] of Object.entries(old)) assert.equal(store[key], value, key);
    assert.deepEqual(lists(), ['A', 'B']);
    assert.equal(await ask(ROUTER, get, '/blog/first'), 's3 /builds/A/blog/first/index.html');
    assert.equal(await ask(ROUTER, get, '/blog/on-demand'), 'server /blog/on-demand');
  });

  it('a redeploy of the same build id keeps the list it replaces until the next deploy', async () => {
    const first = entriesFor('fixed', Array.from({ length: 300 }, (_, i) => `/blog/${i}.png`));
    await deploy(first);
    await deploy(entriesFor('fixed'));
    // The stacked edge reads the first list until CloudFormation replaces its function.
    const outgoing = (key: string) => (key === 'meta' ? first.meta : get(key));
    assert.equal(await ask(ROUTER, outgoing, '/blog/299.png'), 's3 /builds/fixed/blog/299.png');
    assert.equal(await ask(ROUTER, outgoing, '/blog/on-demand'), 'server /blog/on-demand');
    await deploy(entriesFor('fixed'));
    assert.deepEqual(store, entriesFor('fixed'));
  });

  it('a redeploy of the same build id keeps the list of the previous build', async () => {
    await deploy(entriesFor('A', [...FILES, '/blog/only-a.png']));
    await deploy(entriesFor('B'));
    await deploy(entriesFor('B', FILES, { redirects: [{ source: '/old', destination: '/blog', statusCode: 308 }] }));
    assert.deepEqual(lists(), ['A', 'B']);
    assert.equal(await ask(ROUTER, get, '/blog/only-b.png', { pin: 'A' }), 'server /blog/only-b.png');
    assert.equal(await ask(ROUTER, get, '/blog/only-a.png', { pin: 'A' }), 's3 /builds/A/blog/only-a.png');
  });

  it('a redeploy of the same build id knows every file between two batches of keys', async () => {
    const files = (n: number) => Array.from({ length: n }, (_, i) => `/blog/${i}.png`);
    await deploy(entriesFor('fixed', files(9000)));
    let batches = 0;
    onBatch = async () => {
      batches++;
      for (let i = 0; i < 9000; i += 450) assert.match(await ask(ROUTER, get, `/blog/${i}.png`), /^s3 /, `${i} after batch ${batches}`);
    };
    await deploy(entriesFor('fixed', files(9500)));
    assert.ok(batches > 2);
  });

  it('a failed cleanup does not fail the deploy, and the next one makes up for it', async () => {
    mock.method(console, 'warn', () => {});
    await deploy(entriesFor('A'));
    await deploy(entriesFor('B'));
    listFails = true;
    await deploy(entriesFor('C'));
    assert.deepEqual(lists(), ['A', 'B', 'C']);
    listFails = false;
    await deploy(entriesFor('D'));
    assert.deepEqual(lists(), ['C', 'D']);
  });
});

describe('regional asset proxies: a static folder with a server fallback', () => {
  type Proxy = (event: Record<string, unknown>) => Promise<Record<string, unknown>>;
  const plan = buildHostingPlan({ manifest: manifest(), buildId: 'b1', hasServer: true, hasImage: false });
  const opts = { staticRoutes: plan.routes.entries, redirects: [{ source: '/blog/old', destination: '/blog/first', statusCode: 308 as const }] };

  const load = (code: string, answer: (event: unknown) => Buffer, files = FILES) => {
    const invoked: unknown[] = [];
    class Command {
      constructor(readonly input: { Key: string; Payload: string }) {}
    }
    class S3 {
      async send(cmd: Command) {
        if (!files.includes(cmd.input.Key.replace(/^builds\/b1/, ''))) throw Object.assign(new Error('x'), { name: 'NoSuchKey' });
        return { Body: [Buffer.from('file')], ContentLength: 4, ContentType: 'text/plain' };
      }
    }
    class Lambda {
      constructor(options?: { maxAttempts?: number }) {
        assert.equal(options?.maxAttempts, 1, 'a retry would run a POST again');
      }
      async send(cmd: Command) {
        const event = JSON.parse(cmd.input.Payload);
        invoked.push(event);
        return { Payload: answer(event) };
      }
    }
    const mod: { exports: { handler?: Proxy } } = { exports: {} };
    const req = (id: string) =>
      id === 'node:zlib' ? {} : { S3Client: S3, GetObjectCommand: Command, HeadObjectCommand: Command, LambdaClient: Lambda, InvokeCommand: Command };
    const env = { ASSET_BUCKET: 'b', ASSET_KEY_PREFIX: 'builds/b1', SERVER_FUNCTION: 'server' };
    new Function('require', 'exports', 'module', 'process', code)(req, mod.exports, mod, { env });
    const handler = mod.exports.handler;
    assert.ok(handler);
    return { handler, invoked };
  };

  const alb = (path: string, httpMethod = 'GET') => ({ path, httpMethod, multiValueHeaders: { cookie: ['a=1', 'b=2'] } });
  const rest = (path: string, httpMethod = 'GET') => ({ path, httpMethod, headers: {} });
  const http = (path: string, method = 'GET') => ({ rawPath: path, headers: {}, requestContext: { http: { method, path } } });

  for (const [label, code, event] of [
    ['ALB', generateAlbAssetProxyCode(opts), alb],
    ['REST API', generateApiGwAssetProxyCode({ ...opts, bodylessHead: true }), rest],
    ['HTTP API', generateApiGwAssetProxyCode(opts), http],
  ] as const) {
    it(`${label}: hands the server its own event for a URL without a file, and other methods`, async () => {
      const reply = { statusCode: 200, multiValueHeaders: { 'set-cookie': ['x=1', 'y=2'] }, body: 'rendered' };
      const { handler, invoked } = load(code, () => Buffer.from(JSON.stringify(reply)));
      for (const e of [
        event('/blog/on-demand'),
        event('/blog/first', 'POST'),
        event('/blog/a%2Fb'),
        event(DATA_REQUEST),
        // Each door's own form of the query (payload 2.0, 1.0 and the ALB's multi-value one).
        { ...event(DATA_REQUEST), rawQueryString: 'x-sveltekit-invalidated=01', queryStringParameters: DATA_QUERY, multiValueQueryStringParameters: { 'x-sveltekit-invalidated': ['01'] } },
      ]) {
        assert.deepEqual(await handler(e), reply);
        assert.deepEqual(invoked.pop(), e);
      }
      for (const p of ['/blog/first', '/blog/v1.2', '/blog/NOTICE', '/blog/NOTICE/', '/blog/cover.png/', '/blog/c++.txt']) {
        assert.equal((await handler(event(p))).statusCode, 200, p);
        assert.equal((await handler(event(p, 'HEAD'))).statusCode, 200, p);
      }
      assert.equal((await handler(event('/_nuxt/gone.js'))).statusCode, 404);
      assert.equal((await handler(event('/blog/old', 'POST'))).statusCode, 308);
      assert.deepEqual(invoked, []);
    });
  }

  it('REST API: a HEAD without gzip gets the length of a file, and the answer of the server without one', async () => {
    const reply = { statusCode: 200, body: '' };
    const { handler, invoked } = load(generateApiGwAssetProxyCode({ ...opts, bodylessHead: true }), () => Buffer.from(JSON.stringify(reply)));
    // The first and the second key the proxy looks up.
    for (const uri of ['/blog/cover.png', '/blog/NOTICE']) {
      const file = await handler(rest(uri, 'HEAD'));
      assert.deepEqual([file.body, (file.headers as Record<string, string>)['content-length']], ['', '4'], uri);
    }
    assert.deepEqual(invoked, []);
    assert.deepEqual(await handler(rest('/blog/on-demand', 'HEAD')), reply);
    assert.deepEqual(invoked, [rest('/blog/on-demand', 'HEAD')]);
  });

  it('REST API: answers the prerendered home page under a base path, and hands the server its other methods', async () => {
    const routes = [
      { pattern: '/', target: 'static', fallback: 'default' },
      { pattern: '/*', target: 'default' },
    ];
    for (const basePath of ['/app', '/a/b']) {
      const { routes: table, policies } = buildHostingPlan({ manifest: manifest({ basePath, routes }), buildId: 'b1', hasServer: true, hasImage: false });
      const code = generateApiGwAssetProxyCode({ staticRoutes: table.entries, stripPrefix: policies.basePath });
      const { handler, invoked } = load(code, () => Buffer.from(JSON.stringify({ statusCode: 200, body: 'rendered' })), ['/index.html']);
      // The API's resource has no trailing slash, so both forms reach the proxy.
      for (const uri of [basePath, `${basePath}/`]) {
        assert.equal((await handler(rest(uri))).body, Buffer.from('file').toString('base64'), uri);
        assert.equal(invoked.length, 0);
        assert.equal((await handler(rest(uri, 'POST'))).body, 'rendered', uri);
        assert.deepEqual(invoked.pop(), rest(uri, 'POST'));
      }
    }
  });

  it('ALB: answers a file and a redirect in the multi-value shape its target group asks for', async () => {
    const { handler } = load(generateAlbAssetProxyCode(opts), () => Buffer.alloc(0));
    const moved = await handler({ ...alb('/blog/old'), multiValueQueryStringParameters: { tag: ['a', 'b%20c'] } });
    assert.deepEqual((moved.multiValueHeaders as Record<string, string[]>).location, ['/blog/first?tag=a&tag=b%20c']);
    const res = await handler(alb('/blog/cover.png'));
    assert.deepEqual((res.multiValueHeaders as Record<string, string[]>)['content-type'], ['text/plain']);
    assert.equal(res.headers, undefined);
  });

  it('REST API: turns the framing of a streaming server into a buffered response', async () => {
    const prelude = { statusCode: 201, headers: { 'content-type': 'image/png' }, cookies: ['x=1', 'y=2'] };
    const { handler } = load(generateApiGwAssetProxyCode(opts), () =>
      Buffer.concat([Buffer.from(JSON.stringify(prelude)), Buffer.alloc(8), Buffer.from([0, 0xff, 0])]),
    );
    assert.deepEqual(await handler(rest('/blog/on-demand')), {
      statusCode: 201,
      headers: prelude.headers,
      multiValueHeaders: { 'set-cookie': ['x=1', 'y=2'] },
      body: Buffer.from([0, 0xff, 0]).toString('base64'),
      isBase64Encoded: true,
    });
  });
});

describe('uploads of an app with a server', () => {
  it('gives apple-app-site-association the JSON type S3 cannot infer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-upload-'));
    try {
      for (const file of ['assets/.well-known/apple-app-site-association', 'bundle/index.js']) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), '{}');
      }
      const stack = new Stack(new App(), 'Up', { env: { account: '111111111111', region: 'us-east-1' } });
      const compute: DeployManifest['compute'] = { default: { type: 'handler', bundle: path.join(dir, 'bundle'), handler: 'index.handler', placement: 'regional' } };
      new HostingConstruct(stack, 'H', { manifest: manifest({ buildId: 'b1', compute, staticAssets: { directory: path.join(dir, 'assets') } }) });
      const uploads = Object.values(Template.fromStack(stack).findResources('Custom::CDKBucketDeployment'));
      const typed = uploads.filter((u) => u.Properties.SystemMetadata?.['content-type'] === 'application/json');
      assert.deepEqual(typed.map((u) => u.Properties.Include), [['*apple-app-site-association']]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HostingConstruct: a static folder with a server fallback', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-wiring-'));
    for (const file of [...FILES.map((f) => `assets${f}`), 'bundle/index.mjs']) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), 'export const handler = async () => ({});');
    }
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const synth = (frontDoor?: HostingConstructProps['frontDoor'], routes = manifest().routes) => {
    const stack = new Stack(new App(), 'Wiring', { env: { account: '111111111111', region: 'us-east-1' } });
    const compute: DeployManifest['compute'] = {
      default: { type: 'handler', bundle: path.join(dir, 'bundle'), handler: 'index.handler', placement: 'regional', streaming: false },
    };
    new HostingConstruct(stack, 'H', {
      manifest: manifest({ buildId: 'b1', compute, routes, staticAssets: { directory: path.join(dir, 'assets') } }),
      frontDoor,
      // The REST door requires a custom domain.
      ...(typeof frontDoor === 'object' && frontDoor.kind === 'apiGateway' && frontDoor.api === 'rest'
        ? { domain: { domainName: 'app.example.com', hostedZoneId: 'Z1234567890ABC', hostedZone: 'example.com' } }
        : {}),
    });
    return { stack, template: Template.fromStack(stack) };
  };

  it('CloudFront: the deployed router tells the files of the build from server routes', async () => {
    const { template } = synth();
    const [router] = Object.values(
      template.findResources('AWS::CloudFront::Function', { Properties: { FunctionConfig: { Comment: Match.stringLikeRegexp('origin selection') } } }),
    );
    const [keys] = Object.values(template.findResources('AWS::CloudFormation::CustomResource', { Properties: { Entries: Match.anyValue() } }));
    const code: string = router.Properties.FunctionCode;
    const get = reading(JSON.parse(keys.Properties.Entries));
    assert.equal(await ask(code, get, '/blog/first'), 's3 /builds/b1/blog/first/index.html');
    assert.equal(await ask(code, get, '/blog/on-demand'), 'server /blog/on-demand');
  });

  for (const [label, frontDoor] of [
    ['ALB', { kind: 'alb' }],
    ['HTTP API', { kind: 'apiGateway' }],
    ['REST API', { kind: 'apiGateway', api: 'rest' }],
  ] as const) {
    it(`${label}: the asset proxy knows the shared folder and may invoke the server`, () => {
      const { template } = synth(frontDoor);
      const functions = template.findResources('AWS::Lambda::Function');
      const [proxyId, proxy] = Object.entries(functions).find(([, f]) => f.Properties.Environment?.Variables?.ASSET_BUCKET && f.Properties.Code.ZipFile) ?? [];
      assert.ok(proxyId && proxy);
      const routes: [string, number][] = JSON.parse(/^const STATIC_ROUTES = (.*);$/m.exec(proxy.Properties.Code.ZipFile)?.[1] ?? '[]');
      assert.deepEqual(Object.fromEntries(routes), { '/_nuxt/*': 0, '/blog/*': 1, '/blog': 1 });

      const serverId: string | undefined = proxy.Properties.Environment.Variables.SERVER_FUNCTION?.Ref;
      assert.ok(serverId && functions[serverId].Properties.Code.S3Key, 'names the function of the server bundle');
      assert.equal(proxy.Properties.Timeout, 15 + functions[serverId].Properties.Timeout, 'waits for the server');
      const grants = Object.values(template.findResources('AWS::IAM::Policy'))
        .filter((p) => JSON.stringify(p.Properties.Roles) === JSON.stringify([{ Ref: proxy.Properties.Role['Fn::GetAtt'][0] }]))
        .flatMap((p): { Action: string | string[]; Resource: unknown }[] => p.Properties.PolicyDocument.Statement)
        .filter((s) => [s.Action].flat().includes('lambda:InvokeFunction'));
      assert.ok(grants.some((s) => JSON.stringify(s.Resource).includes(`"${serverId}"`)), 'may invoke the server');

      if (label === 'ALB') {
        const group = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::TargetGroup')).find((g) =>
          JSON.stringify(g.Properties.Targets).includes(`"${proxyId}"`),
        );
        assert.deepEqual(
          group?.Properties.TargetGroupAttributes.filter((a: { Key: string }) => a.Key === 'lambda.multi_value_headers.enabled'),
          [{ Key: 'lambda.multi_value_headers.enabled', Value: 'true' }],
        );
      }
    });
  }

  it('warns about a fallback that names no server compute, and about no other', () => {
    const id = Match.stringLikeRegexp('names .* as its fallback');
    const routes = (fallback: string) => [{ pattern: '/docs/*', target: 'static', fallback }, ...manifest().routes];
    Annotations.fromStack(synth(undefined, routes('typo')).stack).hasWarning('*', Match.stringLikeRegexp("'/docs/\\*' names 'typo'"));
    Annotations.fromStack(synth(undefined, routes('s3')).stack).hasNoWarning('*', id);
  });
});

describe('stacked edge: a static folder with a server fallback', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-folders-'));
    for (const file of FILES) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), 'x');
    }
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const synth = (over: Partial<DeployManifest> = {}) => {
    const stack = new Stack(new App(), 'Edge', { env: { account: '111111111111', region: 'us-west-2' } });
    const server = new LambdaFunction(stack, 'Server', { runtime: Runtime.NODEJS_22_X, handler: 'index.handler', code: Code.fromInline('x') });
    const input = buildDoorInput({
      plan: buildHostingPlan({ manifest: manifest(over), buildId: 'b1', hasServer: true, hasImage: false }),
      bucket: new Bucket(stack, 'Assets'),
      staticDir: dir,
      server: { fn: server, streaming: false },
    });
    buildFrontDoor(
      stack,
      cloudFrontEdgeDoor,
      { ...input, upstream: { service: 'alb', url: 'https://r.example.com', originHandle: { domainName: 'r.example.com', protocol: 'https' } } },
      { wiringCheck: false },
    );
    return { stack, template: Template.fromStack(stack) };
  };

  it('sends a file to S3 without the cookies, anything else to the router with every method', async () => {
    const { template } = synth();
    const [dist] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
    const { CacheBehaviors, Origins } = dist.Properties.DistributionConfig;
    const router = Origins.find((o: { CustomOriginConfig?: unknown }) => o.CustomOriginConfig).Id;
    const blog = CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern === '/blog/*');
    assert.equal(blog.TargetOriginId, router);
    assert.equal(router, 'blocks-router');
    assert.ok(blog.AllowedMethods.includes('POST'));
    assert.equal(CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern === '/_nuxt/*').TargetOriginId, 'blocks-s3');

    const code = Object.values(template.findResources('AWS::CloudFront::Function'))
      .map((f) => f.Properties.FunctionCode as string)
      .find((c) => c.includes('findFile'));
    assert.ok(code);
    assertNoAwaitInArguments(code);
    const [keys] = Object.values(template.findResources('AWS::CloudFormation::CustomResource'));
    const get = reading(JSON.parse(keys.Properties.Entries));
    assert.equal(await ask(code, get, '/blog/first'), 's3 /builds/b1/blog/first/index.html');
    assert.equal(await ask(code, get, '/blog/NOTICE'), 's3 /builds/b1/blog/NOTICE');
    assert.equal(await ask(code, get, '/blog/on-demand'), 'server /blog/on-demand');
    assert.equal(await ask(code, get, DATA_REQUEST, { query: { 'x-sveltekit-invalidated': { value: '01' } } }), `server ${DATA_REQUEST}`);
    assert.equal(await ask(code, get, '/blog/first', { method: 'POST' }), 'server /blog/first');

    // The S3 behaviors keep a function without the lookup.
    const fnOf = (behavior: { FunctionAssociations: { FunctionARN: { 'Fn::GetAtt': string[] } }[] }) => behavior.FunctionAssociations[0].FunctionARN['Fn::GetAtt'][0];
    const nuxt = CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern === '/_nuxt/*');
    const functions = template.findResources('AWS::CloudFront::Function');
    assert.ok(!functions[fnOf(nuxt)].Properties.FunctionCode.includes('findFile'));
    assert.ok(functions[fnOf(blog)].DependsOn.includes(fnOf(nuxt)), 'it waits for the uploads the other one waits for');
  });

  it('asks S3 for a file without the cookies and the query of the visitor, as the plain S3 behaviors do', async () => {
    const { template } = synth();
    const code = Object.values(template.findResources('AWS::CloudFront::Function'))
      .map((f) => f.Properties.FunctionCode as string)
      .find((c) => c.includes('findFile'));
    assert.ok(code);
    const [keys] = Object.values(template.findResources('AWS::CloudFormation::CustomResource'));
    const get = reading(JSON.parse(keys.Properties.Entries));
    const cf = { kvs: () => ({ get: async (key: string) => get(key) }), selectRequestOriginById: () => {} };
    const handler = new Function('cf', 'crypto', `${code.replace(/^import .*\n/gm, '')}\nreturn handler;`)(cf, { createHash });
    const request = { method: 'GET', uri: '/blog/cover.png', headers: {}, querystring: { versionId: { value: 'x' } }, cookies: { session: { value: 'x' } } };
    const out = await handler({ request, viewer: { ip: '192.0.2.1' } });
    assert.deepEqual([out.querystring, out.cookies], [{}, {}]);
  });

  type Behavior = { PathPattern: string; TargetOriginId: string; OriginRequestPolicyId?: unknown; FunctionAssociations: { FunctionARN: { 'Fn::GetAtt': string[] } }[] };
  const sections = (n: number): Partial<DeployManifest> => ({
    routes: [
      ...Array.from({ length: n }, (_, i) => ({ pattern: `/section-${i}/*`, target: 'static', fallback: 'default' })),
      { pattern: '/_nuxt/*', target: 'static' },
      { pattern: '/*', target: 'default' },
    ],
  });
  const onlyShared: Partial<DeployManifest> = { routes: [{ pattern: '/blog/*', target: 'static', fallback: 'default' }, { pattern: '/*', target: 'default' }] };

  for (const [label, over, fromS3] of [
    ['23 sections', sections(23), 24],
    ['24 sections', sections(24), 24],
    ['80 sections', sections(80), 24],
    ['only shared routes', onlyShared, 1],
  ] as const) {
    it(`${label}: every origin a function selects is in the distribution, within the behavior quota`, () => {
      const { template } = synth(over);
      const [dist] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
      const { CacheBehaviors, DefaultCacheBehavior, Origins } = dist.Properties.DistributionConfig as {
        CacheBehaviors: Behavior[];
        DefaultCacheBehavior: Behavior;
        Origins: { Id: string; S3OriginConfig?: unknown }[];
      };
      assert.ok(CacheBehaviors.length <= 24);
      const functions = template.findResources('AWS::CloudFront::Function');
      const codeOf = (b: Behavior): string => functions[b.FunctionAssociations[0].FunctionARN['Fn::GetAtt'][0]].Properties.FunctionCode;
      const ids = Origins.map((o) => o.Id);
      const s3 = Origins.find((o) => o.S3OriginConfig)?.Id;
      let served = 0;
      for (const b of [DefaultCacheBehavior, ...CacheBehaviors]) {
        const selected = [...codeOf(b).matchAll(/selectRequestOriginById\('([^']+)'\)/g)].map((m) => m[1]);
        for (const id of selected) assert.ok(ids.includes(id), `${b.PathPattern} selects ${id}`);
        if (b.TargetOriginId === s3 || selected.includes(s3 ?? '')) served++;
      }
      // As many as when each of these behaviors had S3 as its only origin.
      assert.equal(served, fromS3);
      // CloudFront refuses the managed request policies of a custom origin on an S3 one.
      for (const b of CacheBehaviors) {
        if (b.TargetOriginId === s3) assert.notEqual(typeof b.OriginRequestPolicyId, 'string', b.PathPattern);
      }
    });
  }

  it('keeps the folder on S3, with a warning, when the redirects leave no room for the lookup', () => {
    const redirects = Array.from({ length: 145 }, (_, i) => ({ source: `/old-page-${i}/with-a-long-name`, destination: `/new/${i}`, statusCode: 308 as const }));
    const { stack, template } = synth({ redirects });
    template.resourceCountIs('AWS::CloudFront::KeyValueStore', 0);
    Annotations.fromStack(stack).hasWarning('*', Match.stringLikeRegexp('/blog/\\*.*answers 404'));
  });
});
