// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { profileRegion, resolveAwsRegion } from './aws-region.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(__dirname, '../templates/external-hosting/cdk-blocks');

describe('the AWS CLI Region, recorded when the app is created', () => {
  it('is AWS_REGION, then AWS_DEFAULT_REGION, then the profile, and refuses what is not a Region code', () => {
    const profile = () => 'eu-west-2';
    assert.deepStrictEqual(resolveAwsRegion({ env: { AWS_REGION: 'us-west-2', AWS_DEFAULT_REGION: 'ap-south-1' }, fromProfile: profile }), { region: 'us-west-2', source: 'AWS_REGION' });
    assert.deepStrictEqual(resolveAwsRegion({ env: { AWS_DEFAULT_REGION: 'ap-south-1' }, fromProfile: profile }), { region: 'ap-south-1', source: 'AWS_DEFAULT_REGION' });
    assert.deepStrictEqual(resolveAwsRegion({ env: { AWS_PROFILE: 'dev' }, fromProfile: profile }), { region: 'eu-west-2', source: 'AWS CLI profile dev' });
    assert.strictEqual(resolveAwsRegion({ env: {}, fromProfile: () => undefined }), undefined);
    assert.throws(() => resolveAwsRegion({ env: { AWS_REGION: 'Ohio' } }), /not an AWS Region code/);
  });

  it('reads the profile with `aws configure get region`, and is undefined without one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aws-region-'));
    try {
      const config = join(dir, 'config');
      writeFileSync(config, '[default]\nregion = eu-north-1\n[profile dev]\nregion = ap-northeast-1\n');
      const env: NodeJS.ProcessEnv = { ...process.env, AWS_CONFIG_FILE: config, AWS_SHARED_CREDENTIALS_FILE: join(dir, 'none') };
      delete env.AWS_PROFILE;
      const hasAws = profileRegion(env) !== undefined;
      if (hasAws) {
        assert.strictEqual(profileRegion(env), 'eu-north-1');
        assert.strictEqual(profileRegion({ ...env, AWS_PROFILE: 'dev' }), 'ap-northeast-1');
      }
      assert.strictEqual(profileRegion({ ...env, AWS_CONFIG_FILE: join(dir, 'missing') }), undefined);
      assert.strictEqual(profileRegion({ ...env, PATH: dir }), undefined, 'no aws on PATH');
      if (hasAws) assert.throws(() => profileRegion({ ...env, AWS_PROFILE: 'no-such-profile' }), /aws configure get region` failed: .*no-such-profile/, 'names the real cause');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const { readStackRegion } = await import(pathToFileURL(join(TEMPLATE, 'stack-region.ts')).href);
describe("the stack's Region (cdk-blocks/stack-region.ts)", () => {
  function app(cdkJson: object | undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'stack-region-'));
    if (cdkJson) writeFileSync(join(dir, 'cdk.json'), JSON.stringify(cdkJson));
    return dir;
  }
  it("is cdk.json's region, whatever the profile says", () => {
    const dir = app({ app: 'x', region: 'us-east-2' });
    try {
      assert.strictEqual(readStackRegion(dir, { CDK_DEFAULT_REGION: 'eu-west-1' }), 'us-east-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("falls back to the CDK CLI's Region, and refuses none at all", () => {
    const dir = app({ app: 'x' });
    try {
      assert.strictEqual(readStackRegion(dir, { CDK_DEFAULT_REGION: 'eu-west-1' }), 'eu-west-1');
      assert.throws(() => readStackRegion(dir, {}), /No AWS Region: cdk\.json has no "region"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
