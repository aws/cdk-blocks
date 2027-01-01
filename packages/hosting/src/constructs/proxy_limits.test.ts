// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The regional doors serve static files through a Lambda asset proxy, which
 * answers with the whole file base64-encoded in its JSON response — so a file
 * is capped by the response limit of that path: 1 MB for an ALB Lambda
 * target, 6 MB for a Lambda behind API Gateway (Lambda's synchronous response
 * limit, under API Gateway's 10 MB payload limit). Synth lists every build
 * asset over the limit (`@aws-cdk-blocks/hosting:AssetExceedsProxyLimit`).
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { App, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import type { DeployManifest } from '../manifest/types.js';
import { HostingConstruct, type HostingConstructProps } from './hosting_construct.js';

const API_URL = 'https://abc123.execute-api.us-west-2.amazonaws.com/prod/cdk-blocks/api';
const WARNING = '@aws-cdk-blocks/hosting:AssetExceedsProxyLimit';

describe('a build asset too large for the Lambda asset proxy is reported at synth', () => {
  let tmpDir: string;
  let bundleDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-proxy-limits-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html></html>');
    fs.mkdirSync(path.join(tmpDir, 'assets'));
    fs.mkdirSync(path.join(tmpDir, 'downloads'));
    // Random bytes don't compress, so the gzip the proxy applies doesn't shrink these.
    // 700 KB → 933 KB of base64: under the ALB's 1 MB.
    fs.writeFileSync(path.join(tmpDir, 'assets', 'small.js'), randomBytes(700 * 1024));
    // 800 KB → 1.07 MB of base64: over the ALB's 1 MB, under API Gateway's 6 MB.
    fs.writeFileSync(path.join(tmpDir, 'assets', 'vendor.js'), randomBytes(800 * 1024));
    // 2 MB of ordinary (compressible) JavaScript: over 1 MB raw, a few KB gzipped,
    // which is how the proxy serves it to a browser.
    fs.writeFileSync(path.join(tmpDir, 'assets', 'bundle.js'), 'export const a = 1;\n'.repeat(100_000));
    // The same size of an image, which is never compressed.
    fs.writeFileSync(path.join(tmpDir, 'assets', 'hero.png'), Buffer.alloc(2 * 1024 * 1024, 1));
    // 5 MB → 6.7 MB of base64: over both.
    fs.writeFileSync(path.join(tmpDir, 'downloads', 'manual.pdf'), Buffer.alloc(5 * 1024 * 1024, 1));
    bundleDir = path.join(tmpDir, 'server');
    fs.mkdirSync(bundleDir);
    fs.writeFileSync(path.join(bundleDir, 'run.sh'), '#!/bin/sh\nnode server.js');
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const spa = (): DeployManifest => ({
    version: 1,
    buildId: 'limits1',
    compute: {},
    staticAssets: { directory: tmpDir, spaFallback: true },
    routes: [{ pattern: '/*', target: 'static' }],
  });
  const ssr = (): DeployManifest => ({
    version: 1,
    buildId: 'limits2',
    compute: {
      server: { type: 'http-server', bundle: bundleDir, entrypoint: 'run.sh', port: 3000, placement: 'regional' },
    },
    staticAssets: { directory: tmpDir },
    routes: [
      { pattern: '/assets/*', target: 'static' },
      { pattern: '/*', target: 'server' },
    ],
  });
  const warnings = (
    manifest: DeployManifest,
    frontDoor: HostingConstructProps['frontDoor'],
    extra: Partial<HostingConstructProps> = {},
  ): string[] => {
    // A sandbox deploy: a plain-HTTP ALB door with an API fails synth in production (PlainHttpFrontDoorError).
    const stack = new Stack(new App({ context: { sandboxMode: 'true' } }), 'S', { env: { account: '111111111111', region: 'us-west-2' } });
    new HostingConstruct(stack, 'Hosting', { manifest, frontDoor, ...extra });
    return Annotations.fromStack(stack)
      .findWarning('*', Match.stringLikeRegexp(WARNING))
      .map((w) => String(w.entry.data));
  };

  it('ALB: lists every asset whose base64 response exceeds 1 MB', () => {
    const found = warnings(spa(), { kind: 'alb' }, { backendApi: { url: API_URL } });
    assert.equal(found.length, 1);
    assert.match(found[0], /\/assets\/vendor\.js/);
    assert.match(found[0], /\/downloads\/manual\.pdf/);
    assert.doesNotMatch(found[0], /small\.js/);
    assert.match(found[0], /1 MB/);
  });

  it('measures a compressible file gzipped (as the proxy serves it), a binary one as is', () => {
    const found = warnings(spa(), { kind: 'alb' });
    assert.equal(found.length, 1);
    assert.doesNotMatch(found[0], /bundle\.js/);
    assert.match(found[0], /\/assets\/hero\.png/);
  });

  it('API Gateway: uses its own (Lambda 6 MB) limit', () => {
    const found = warnings(spa(), { kind: 'apiGateway' }, { backendApi: { url: API_URL } });
    assert.equal(found.length, 1);
    assert.match(found[0], /\/downloads\/manual\.pdf/);
    assert.doesNotMatch(found[0], /vendor\.js/);
    assert.match(found[0], /6 MB/);
  });

  it('the stacked router alone does not check: what reaches it depends on the edge in front (which checks)', () => {
    // See cloudfront_edge_door.test.ts: the edge lists only the files no S3
    // behavior serves.
    assert.deepEqual(warnings(spa(), { kind: 'stackedRouter' }, { backendApi: { url: API_URL } }), []);
    assert.deepEqual(warnings(ssr(), { kind: 'stackedRouter' }, { backendApi: { url: API_URL } }), []);
  });

  it('CloudFront: no warning (S3 serves the files directly)', () => {
    assert.deepEqual(warnings(spa(), undefined), []);
  });
});

describe("an explicit bodySizeLimit above the compute's own limit is reported at synth", () => {
  const MIB = 1024 * 1024;
  const WEB_FUNCTION = { compute: { type: 'web-function' } } as const;
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-body-limit-'));
    fs.mkdirSync(path.join(tmpDir, 'client'));
    fs.writeFileSync(path.join(tmpDir, 'client', 'index.html'), '<html></html>');
    fs.mkdirSync(path.join(tmpDir, 'server'));
    fs.writeFileSync(path.join(tmpDir, 'server', 'index.mjs'), '');
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const synth = (bodySizeLimit: number | undefined, props: Partial<HostingConstructProps> = {}) => {
    const stack = new Stack(new App({ context: { sandboxMode: 'true' } }), 'S', { env: { account: '111111111111', region: 'us-west-2' } });
    new HostingConstruct(stack, 'Hosting', {
      manifest: {
        version: 1,
        buildId: 'body1',
        compute: {
          default: {
            type: 'http-server',
            bundle: path.join(tmpDir, 'server'),
            entrypoint: 'index.mjs',
            port: 3000,
            placement: 'regional',
            ...(bodySizeLimit !== undefined ? { bodySizeLimit } : {}),
          },
        },
        staticAssets: { directory: path.join(tmpDir, 'client') },
        routes: [{ pattern: '/*', target: 'default' }],
      },
      ...props,
    });
    return stack;
  };
  const warnings = (stack: Stack): string[] =>
    Annotations.fromStack(stack)
      .findWarning('*', Match.stringLikeRegexp('@aws-cdk-blocks/hosting:BodySizeLimitAboveLambda'))
      .map((w) => String(w.entry.data));

  const cases: Array<[string, number | undefined, Partial<HostingConstructProps>, RegExp | undefined]> = [
    ['Lambda, no explicit limit', undefined, {}, undefined],
    ['Lambda, 4.4 MiB', 4.4 * MIB, {}, undefined],
    ['Lambda, 4.6 MiB', 4.6 * MIB, {}, /about 4\.4 MiB/],
    ['Lambda, no limit in the app', Infinity, {}, /is unlimited, but .*about 4\.4 MiB/],
    ['Lambda behind an HTTP API, 4.6 MiB', 4.6 * MIB, { frontDoor: { kind: 'apiGateway' } }, /about 4\.4 MiB/],
    ['Lambda behind an ALB, 1 MiB', MIB, { frontDoor: { kind: 'alb' } }, undefined],
    ['Lambda behind an ALB, 2 MiB', 2 * MIB, { frontDoor: { kind: 'alb' } }, /at most 1 MB/],
    ['Lambda behind the stacked router, 2 MiB', 2 * MIB, { frontDoor: { kind: 'stackedRouter' } }, /at most 1 MB/],
    ['Web Function, 50 MiB', 50 * MIB, WEB_FUNCTION, undefined],
  ];
  for (const [label, bodySizeLimit, props, expected] of cases) {
    it(`${label}: ${expected ? 'warns' : 'no warning'}`, () => {
      const found = warnings(synth(bodySizeLimit, props));
      assert.equal(found.length, expected ? 1 : 0);
      if (expected) assert.match(found[0], expected);
    });
  }

  it('leaves the template unchanged', () => {
    for (const props of [{}, WEB_FUNCTION]) {
      assert.deepEqual(
        Template.fromStack(synth(50 * MIB, props)).toJSON(),
        Template.fromStack(synth(undefined, props)).toJSON(),
      );
    }
  });
});
