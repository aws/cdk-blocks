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
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import type { DeployManifest } from '../manifest/types.js';
import { HostingConstruct, type HostingConstructProps } from './hosting_construct.js';
import { listFiles } from './proxy_limits.js';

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

  it('lists a compressible file that fits only gzipped apart from the files that never fit', () => {
    const found = warnings(spa(), { kind: 'alb' });
    assert.equal(found.length, 1);
    const [never, gzipOnly] = found[0].split('fit only gzipped');
    assert.match(never, /\/assets\/hero\.png/);
    assert.doesNotMatch(never, /bundle\.js/);
    assert.match(gzipOnly, /\/assets\/bundle\.js/);
    assert.doesNotMatch(gzipOnly, /hero\.png|vendor\.js/);
  });

  it('warns when the only file over the limit fits gzipped', () => {
    for (const file of ['assets/vendor.js', 'assets/hero.png', 'downloads/manual.pdf']) fs.rmSync(path.join(tmpDir, file));
    const found = warnings(spa(), { kind: 'alb' });
    assert.equal(found.length, 1);
    assert.match(found[0], /1 build asset\(s\) fit only gzipped.*\/assets\/bundle\.js/);
    assert.doesNotMatch(found[0], /too large to be sent whole/);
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

describe('listFiles', () => {
  it('lists the files of the uploaded asset: links are followed, a broken one and a cycle are not', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosting-links-'));
    try {
      const write = (file: string) => {
        fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
        fs.writeFileSync(path.join(tmp, file), 'four');
      };
      write('site/docs/real.txt');
      write('shared/logo.txt');
      write('shared/manuals/m.txt');
      const link = (target: string, file: string) => fs.symlinkSync(target, path.join(tmp, 'site', file));
      link('../../shared/logo.txt', 'docs/logo.txt');
      link('../../shared/manuals', 'docs/manuals');
      link('docs/real.txt', 'inside.txt');
      link('docs', 'docs-link');
      link('../nowhere', 'broken.txt');
      link('.', 'docs/loop');
      const files = listFiles(path.join(tmp, 'site'));
      assert.deepEqual(files.map(([file]) => file).sort(), [
        '/docs-link/logo.txt',
        '/docs-link/manuals/m.txt',
        '/docs-link/real.txt',
        '/docs/logo.txt',
        '/docs/manuals/m.txt',
        '/docs/real.txt',
        '/inside.txt',
      ]);
      assert.ok(files.every(([, bytes]) => bytes === 4));

      const app = new App({ outdir: path.join(tmp, 'out') });
      const asset = new Asset(new Stack(app, 'S'), 'A', { path: path.join(tmp, 'site') });
      app.synth();
      const staged = path.join(tmp, 'out', asset.assetPath);
      for (const [file] of files) assert.ok(fs.statSync(path.join(staged, file)).isFile(), file);
      assert.equal(fs.existsSync(path.join(staged, 'broken.txt')), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
