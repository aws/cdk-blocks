// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Lambda entry for `AmplifyBucketCors`: wires the handler logic
 * (amplify_bucket_cors_handler.ts) to the real S3 client. Bundled at build time
 * (scripts/bundle-handlers.mjs).
 */
import { GetBucketCorsCommand, PutBucketCorsCommand, DeleteBucketCorsCommand, S3Client } from '@aws-sdk/client-s3';
import { onEvent as onEventImpl, type BucketCorsApi, type CorsRule } from './amplify_bucket_cors_handler.js';

const s3 = new S3Client({});

const api: BucketCorsApi = {
  async getRules(Bucket) {
    try {
      const r = await s3.send(new GetBucketCorsCommand({ Bucket }));
      return (r.CORSRules ?? []) as CorsRule[];
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchCORSConfiguration') return [];
      throw e;
    }
  },
  async putRules(Bucket, rules) {
    if (rules.length === 0) await s3.send(new DeleteBucketCorsCommand({ Bucket }));
    else await s3.send(new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: rules } }));
  },
  log: (line) => console.log(line),
};

export const onEvent = (event: Parameters<typeof onEventImpl>[0]) => onEventImpl(event, api);
