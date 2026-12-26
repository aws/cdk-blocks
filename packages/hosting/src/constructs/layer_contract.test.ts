// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { App, Stack } from 'aws-cdk-lib';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { originHandleFromUrl } from './layer.js';

const staticDir = mkdtempSync(join(tmpdir(), 'layer-'));
writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>x</title>');

const freshStack = (id: string) => new Stack(new App(), id, { env: { account: '111111111111', region: 'us-west-2' } });

describe('originHandleFromUrl — derives the attach point from a door url', () => {
  it('a literal url → its host and scheme', () => {
    assert.deepEqual(originHandleFromUrl('https://d123.cloudfront.net/app'), {
      domainName: 'd123.cloudfront.net',
      protocol: 'https',
    });
    assert.deepEqual(originHandleFromUrl('http://site.s3-website-us-west-2.amazonaws.com'), {
      domainName: 'site.s3-website-us-west-2.amazonaws.com',
      protocol: 'http',
    });
  });

  it('a token url → the host is sliced in-template (Fn::Select/Fn::Split), the scheme from the literal prefix', () => {
    const stack = freshStack('Tok');
    const bucket = new Bucket(stack, 'B');
    const handle = originHandleFromUrl(`https://${bucket.bucketRegionalDomainName}/x`);
    assert.equal(handle.protocol, 'https');
    const resolved = stack.resolve(handle.domainName);
    assert.ok(resolved['Fn::Select'], `expected an in-template Fn::Select, got ${JSON.stringify(resolved)}`);
    assert.equal(resolved['Fn::Select'][0], 2);
    assert.ok(resolved['Fn::Select'][1]['Fn::Split'], 'split on "/"');
  });
});

