// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type BucketCorsApi, type BucketCorsProps, type CorsRule, onEvent, RULE_ID, siteRule } from './amplify_bucket_cors_handler.js';

/** Fake S3: each bucket's CORS rules, and the calls made. */
function fakeS3(initial: Record<string, CorsRule[]>, opts: { allowed?: () => string[]; error?: () => Error } = {}) {
  const buckets = new Map(Object.entries(initial).map(([k, v]) => [k, [...v]]));
  const calls: string[] = [];
  /** Like the function's IAM policy: only the listed buckets. */
  const deny = (b: string) => {
    if (opts.allowed && !opts.allowed().includes(b)) throw opts.error?.() ?? Object.assign(new Error('Access Denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  };
  const api: BucketCorsApi = {
    async getRules(b) {
      calls.push(`get ${b}`);
      deny(b);
      const r = buckets.get(b);
      if (!r) throw Object.assign(new Error('gone'), { name: 'NoSuchBucket' });
      return r;
    },
    async putRules(b, rules) {
      calls.push(`put ${b}`);
      deny(b);
      buckets.set(b, rules);
    },
    log: () => {},
  };
  return { api, calls, rules: (b: string) => buckets.get(b) };
}

const appRule: CorsRule = { AllowedOrigins: ['https://shop.example.com'], AllowedMethods: ['GET'] };
const props: BucketCorsProps = { Buckets: '["uploads","docs"]', Url: 'https://shop.amplify.app', EnvironmentName: 'production' };
const create = (p: BucketCorsProps) => ({ RequestType: 'Create' as const, ResourceProperties: p });

describe('amplify bucket CORS: the origins', () => {
  it("the environment's own origin only, for GET, PUT and HEAD", () => {
    const rule = siteRule('https://shop.amplify.app');
    assert.deepEqual(rule.AllowedOrigins, ['https://shop.amplify.app']);
    assert.deepEqual(rule.AllowedMethods, ['GET', 'PUT', 'HEAD']);
    assert.deepEqual(rule.ExposeHeaders, ['ETag'], 'S3 names the field ExposeHeaders');
    assert.deepEqual(siteRule('https://preview-p2ie--shop.amplify.app/').AllowedOrigins, ['https://preview-p2ie--shop.amplify.app']);
  });

  it("production's rule allows no other environment or deployment of the app", () => {
    const allowed = new Set(siteRule('https://shop.amplify.app').AllowedOrigins);
    for (const o of ['https://preview-csw5--shop.amplify.app', 'https://n5cm1o5a4d--shop.amplify.app', 'https://staging-ab12--shop.amplify.app', 'https://x--shop.amplify.app']) {
      assert.ok(!allowed.has(o), o);
    }
    assert.ok(!siteRule('https://shop.amplify.app').AllowedOrigins.some((o) => o.includes('*')), 'no wildcard');
  });

  it('refuses a URL that is not https, or a host it cannot read', () => {
    assert.throws(() => siteRule('http://shop.amplify.app'), /not an https URL/);
    assert.throws(() => siteRule(''), /not an https URL/);
    for (const u of ['https://shop_x.amplify.app', 'https://shop.amplify.app.', 'https://-shop.amplify.app', 'https://shop..amplify.app']) {
      assert.throws(() => siteRule(u), /host this handler can't read/, u);
    }
  });
});

describe('amplify bucket CORS: onEvent', () => {
  it("adds one rule to each bucket and keeps the app's rules", async () => {
    const f = fakeS3({ uploads: [], docs: [appRule] });
    await onEvent(create(props), f.api);
    const ours = siteRule(props.Url);
    assert.deepEqual(f.rules('uploads'), [ours]);
    assert.deepEqual(f.rules('docs'), [appRule, ours]);
  });

  it('a rerun replaces its own rule rather than adding a second', async () => {
    const f = fakeS3({ uploads: [{ ...siteRule('https://old.amplify.app') }], docs: [] });
    await onEvent({ ...create(props), RequestType: 'Update', PhysicalResourceId: 'x', OldResourceProperties: props }, f.api);
    assert.deepEqual(f.rules('uploads'), [siteRule(props.Url)]);
  });

  it('puts the rule back after CloudFormation rewrote the bucket and dropped it', async () => {
    const f = fakeS3({ uploads: [appRule], docs: [] });
    await onEvent({ RequestType: 'Update', PhysicalResourceId: 'x', ResourceProperties: { ...props, Declared: 'v2' }, OldResourceProperties: { ...props, Declared: 'v1' } }, f.api);
    assert.ok(f.rules('uploads')?.some((r) => r.ID === RULE_ID));
  });

  it('removes its rule from a bucket it no longer lists, and from every bucket on Delete, keeping the rest', async () => {
    const ours = siteRule(props.Url);
    const f = fakeS3({ uploads: [ours], docs: [appRule, ours] });
    await onEvent({ RequestType: 'Update', PhysicalResourceId: 'x', ResourceProperties: { ...props, Buckets: '["uploads"]' }, OldResourceProperties: props }, f.api);
    assert.deepEqual(f.rules('docs'), [appRule]);
    await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'x', ResourceProperties: { ...props, Buckets: '["uploads"]' } }, f.api);
    assert.deepEqual(f.rules('uploads'), []);
  });

  it('a bucket already gone is not an error on Delete', async () => {
    const f = fakeS3({});
    await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'x', ResourceProperties: props }, f.api);
  });

  it('a Delete leaves a bucket without its rule untouched', async () => {
    const f = fakeS3({ uploads: [appRule], docs: [] });
    await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'x', ResourceProperties: props }, f.api);
    assert.deepEqual(f.calls.filter((c) => c.startsWith('put')), []);
  });

  it('a replaced bucket the function may no longer reach does not fail the update, and the new one gets the rule', async () => {
    // CloudFormation narrows the policy to the new list before the resource updates.
    let allowed = ['new', 'docs'];
    const f = fakeS3({ old: [siteRule(props.Url)], new: [], docs: [siteRule(props.Url)] }, { allowed: () => allowed });
    const oldProps = { ...props, Buckets: '["old","docs"]' };
    const newProps = { ...props, Buckets: '["new","docs"]' };
    await onEvent({ RequestType: 'Update', PhysicalResourceId: 'x', ResourceProperties: newProps, OldResourceProperties: oldProps }, f.api);
    assert.ok(f.rules('new')?.some((r) => r.ID === RULE_ID));
    assert.ok(f.rules('old')?.some((r) => r.ID === RULE_ID), 'left on the old bucket, which CloudFormation deletes next');

    // The rollback: the policy goes back first, then the resource updates back.
    allowed = ['old', 'docs'];
    await onEvent({ RequestType: 'Update', PhysicalResourceId: 'x', ResourceProperties: oldProps, OldResourceProperties: newProps }, f.api);
    assert.ok(f.rules('old')?.some((r) => r.ID === RULE_ID));
  });

  it('AccessDenied on a bucket it lists still fails the deploy', async () => {
    const f = fakeS3({ uploads: [], docs: [] }, { allowed: () => ['docs'] });
    await assert.rejects(onEvent(create(props), f.api), /Access Denied/);
  });

  it('a removed bucket it may no longer reach does not fail a Delete either', async () => {
    const f = fakeS3({ uploads: [siteRule(props.Url)], docs: [] }, { allowed: () => [] });
    await onEvent({ RequestType: 'Delete', PhysicalResourceId: 'x', ResourceProperties: props }, f.api);
  });

  const oldProps = { ...props, Buckets: '["old","docs"]' };
  const newProps = { ...props, Buckets: '["new","docs"]' };
  const replace = { RequestType: 'Update' as const, PhysicalResourceId: 'x', ResourceProperties: newProps, OldResourceProperties: oldProps };
  const onUnlisted = (error: () => Error) => fakeS3({ old: [siteRule(props.Url)], new: [], docs: [] }, { allowed: () => ['new', 'docs'], error });

  it('AccessDenied is recognized by its name alone, and by HTTP 403 alone', async () => {
    await onEvent(replace, onUnlisted(() => Object.assign(new Error('denied'), { name: 'AccessDenied' })).api);
    await onEvent(replace, onUnlisted(() => Object.assign(new Error('Forbidden'), { name: 'Unknown', $metadata: { httpStatusCode: 403 } })).api);
  });

  it('any other error on a bucket it no longer lists still fails the update', async () => {
    await assert.rejects(onEvent(replace, onUnlisted(() => Object.assign(new Error('Slow Down'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } })).api), /Slow Down/);
    await assert.rejects(onEvent(replace, onUnlisted(() => Object.assign(new Error('Internal Error'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } })).api), /Internal Error/);
  });
});
