// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { PLATFORM_APP_DOMAIN, PLATFORM_CONFIG_FILES } from './hosting-platform.js';
const CONFIG_FILE = PLATFORM_CONFIG_FILES[0];
const DOMAIN = PLATFORM_APP_DOMAIN;

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting/cdk-blocks');
// Node strips types from .ts imports, so the shipped platform.ts is tested as-is.
const platform = await import(pathToFileURL(join(TEMPLATE, 'platform.ts')).href);

/** An app whose host `npm run deploy` read from the platform: `<name>.<domain>`. */
function appDir(name: string): string {
  process.env.BLOCKS_PLATFORM_APP_HOST = `${name}.${DOMAIN}`;
  const dir = mkdtempSync(join(tmpdir(), 'bucket-cors-'));
  writeFileSync(join(dir, CONFIG_FILE), `{\n  // comment\n  "name": "${name}",\n}\n`);
  return dir;
}

/** Same shape as FileBucket: a construct whose `bucket` is the child `bucket`. */
class FakeFileBucket extends Construct {
  readonly bucket: s3.IBucket;
  constructor(scope: Construct, id: string, opts: { existing?: string; cors?: s3.CorsRule[] } = {}) {
    super(scope, id);
    this.bucket = opts.existing
      ? s3.Bucket.fromBucketName(this, 'bucket', opts.existing)
      : new s3.Bucket(this, 'bucket', { cors: opts.cors });
  }
}

function corsOf(stack: cdk.Stack): Record<string, any[] | undefined> {
  const resources = cdk.assertions.Template.fromStack(stack).findResources('AWS::S3::Bucket');
  return Object.fromEntries(Object.entries(resources).map(([id, r]: [string, any]) => [id, r.Properties?.CorsConfiguration?.CorsRules]));
}

describe('external hosting FileBucket CORS', () => {
  it('has no site origins until the platform has issued the app host', () => {
    const dir = appDir('my-site');
    delete process.env.BLOCKS_PLATFORM_APP_HOST;
    try {
      assert.deepStrictEqual(platform.platformBucketOrigins(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('origins are the production URL and the labelled URLs, one * each', () => {
    const dir = appDir('my-site');
    try {
      const origins: string[] = platform.platformBucketOrigins(dir);
      assert.deepStrictEqual(origins, [`https://my-site.${DOMAIN}`, `https://*--my-site.${DOMAIN}`]);
      for (const o of origins) assert.ok(o.split('*').length <= 2, `${o} has more than one *`);
      assert.deepStrictEqual(platform.platformBucketOrigins(dir, { sandbox: true }).slice(2), ['http://localhost:*', 'http://127.0.0.1:*']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every origin the API pattern accepts is covered by a bucket origin', () => {
    const dir = appDir('shop');
    try {
      const apiPatterns = platform.platformOriginPatterns(`shop.${DOMAIN}`).map((p: string) => new RegExp(p));
      const api = { test: (o: string) => apiPatterns.some((r: RegExp) => r.test(o)) };
      const bucket = platform.platformBucketOrigins(dir).map((o: string) => new RegExp(`^${o.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === '*' ? '.*' : `\\${c}`))}$`));
      for (const origin of [`https://shop.${DOMAIN}`, `https://n5cm1o5a4d--shop.${DOMAIN}`, `https://preview-csw5--shop.${DOMAIN}`]) {
        assert.ok(api.test(origin), origin);
        assert.ok(bucket.some((re: RegExp) => re.test(origin)), origin);
      }
      for (const origin of [`https://shop.${DOMAIN}.evil.example`, `http://shop.${DOMAIN}`, `https://other.${DOMAIN}`]) {
        assert.ok(!bucket.some((re: RegExp) => re.test(origin)), origin);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds one rule to each FileBucket it creates, keeps the app rules, skips wrapped and unrelated buckets', () => {
    const dir = appDir('shop');
    try {
      const app = new cdk.App();
      const stack = new cdk.Stack(app, 'S');
      new FakeFileBucket(stack, 'uploads');
      new FakeFileBucket(stack, 'docs', { cors: [{ allowedOrigins: ['https://shop.example.com'], allowedMethods: [s3.HttpMethods.GET] }] });
      new FakeFileBucket(stack, 'wrapped', { existing: 'someone-elses-bucket' });
      new s3.Bucket(stack, 'unrelated');
      assert.strictEqual(platform.applyPlatformBucketCors(stack, dir), 2);

      const cors = corsOf(stack);
      const byPrefix = (p: string) => Object.entries(cors).find(([id]) => id.startsWith(p))?.[1];
      const platformRule = {
        AllowedOrigins: [`https://shop.${DOMAIN}`, `https://*--shop.${DOMAIN}`],
        AllowedMethods: ['GET', 'PUT', 'HEAD'],
        AllowedHeaders: ['*'],
        ExposedHeaders: ['ETag'],
        MaxAge: 3000,
      };
      assert.deepStrictEqual(byPrefix('uploads'), [platformRule]);
      assert.deepStrictEqual(byPrefix('docs'), [{ AllowedOrigins: ['https://shop.example.com'], AllowedMethods: ['GET'] }, platformRule]);
      assert.strictEqual(byPrefix('unrelated'), undefined);
      assert.strictEqual(Object.keys(cors).length, 3, 'the wrapped bucket is not a resource of this stack');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds nothing without an app host', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bucket-cors-'));
    delete process.env.BLOCKS_PLATFORM_APP_HOST;
    try {
      const stack = new cdk.Stack(new cdk.App(), 'S');
      new FakeFileBucket(stack, 'uploads');
      assert.strictEqual(platform.applyPlatformBucketCors(stack, dir), 0);
      assert.deepStrictEqual(Object.values(corsOf(stack)), [undefined]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('external hosting public origin on the functions', () => {
  it('sets BLOCKS_PUBLIC_ORIGIN on every Lambda function, so a changed origin replaces warm ones', async () => {
    const lambda = await import('aws-cdk-lib/aws-lambda');
    const stack = new cdk.Stack(new cdk.App(), 'S');
    for (const id of ['a', 'b']) new lambda.Function(stack, id, { runtime: lambda.Runtime.NODEJS_22_X, handler: 'i.h', code: lambda.Code.fromInline('x') });
    new s3.Bucket(stack, 'not-a-function');
    assert.strictEqual(platform.pinPublicOriginOnFunctions(stack, 'https://preview-ab12--shop.example'), 2);
    const fns = Object.values(cdk.assertions.Template.fromStack(stack).findResources('AWS::Lambda::Function')) as any[];
    assert.deepStrictEqual(fns.map((f) => f.Properties.Environment.Variables.BLOCKS_PUBLIC_ORIGIN), ['https://preview-ab12--shop.example', 'https://preview-ab12--shop.example']);
  });
});
