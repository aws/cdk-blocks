// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Adds an Amplify site's origins to the CORS configuration of S3 buckets, after
 * the site deploy, so the site can use presigned URLs on them. See
 * amplify_bucket_cors_handler.ts for why this is a custom resource and how the
 * rule is kept alongside the buckets' own rules.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CustomResource, Duration, Lazy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { Provider } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { RULE_ID, RULE_VERSION } from './amplify_bucket_cors_handler.js';
import { DEFAULT_NODE_RUNTIME } from './node_runtime.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Pre-bundled by scripts/bundle-handlers.mjs. Dotless basename (see kv_keys.ts). */
const HANDLER_BUNDLE = join(__dirname, 'amplify_bucket_cors_bundle.mjs');

export type AmplifyBucketCorsProps = {
  /** The buckets to add the rule to. */
  readonly buckets: s3.Bucket[];
  /** The environment's URL (a token from the site deploy). */
  readonly url: string;
  /** The environment's name, to read the app host from a non-production URL. */
  readonly environmentName: string;
};

export class AmplifyBucketCors extends Construct {
  readonly resource: CustomResource;

  constructor(scope: Construct, id: string, props: AmplifyBucketCorsProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const fn = new LambdaFunction(this, 'Fn', {
      code: Code.fromAsset(dirname(HANDLER_BUNDLE), { exclude: ['*', '!amplify_bucket_cors_bundle.mjs'] }),
      handler: 'amplify_bucket_cors_bundle.onEvent',
      runtime: DEFAULT_NODE_RUNTIME,
      timeout: Duration.minutes(2),
    });
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetBucketCORS', 's3:PutBucketCORS'],
        resources: props.buckets.map((b) => b.bucketArn),
      }),
    );
    const provider = new Provider(this, 'Provider', { onEventHandler: fn });
    this.resource = new CustomResource(this, 'Resource', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::AmplifyBucketCors',
      properties: {
        Buckets: stack.toJsonString(props.buckets.map((b) => b.bucketName)),
        Url: props.url,
        EnvironmentName: props.environmentName,
        RuleVersion: RULE_VERSION,
        // The buckets' declared rules: CloudFormation rewrites a bucket's CORS when
        // they change, which drops this rule, so a change reruns the handler.
        Declared: Lazy.string({
          produce: () =>
            stack.toJsonString(props.buckets.map((b) => (b.node.defaultChild as s3.CfnBucket).corsConfiguration ?? null)),
        }),
      },
    });
    for (const b of props.buckets) this.resource.node.addDependency(b);
    // The rule is merged with each bucket's own rules by its ID, and S3 allows 100.
    this.node.addValidation({
      validate: () =>
        props.buckets.flatMap((b) => {
          // The L2 bucket keeps its rules in a Lazy: resolve it.
          const cors = stack.resolve((b.node.defaultChild as s3.CfnBucket).corsConfiguration) as { corsRules?: { id?: string }[] } | undefined;
          const rules = cors?.corsRules ?? [];
          return [
            ...(rules.some((r) => r.id === RULE_ID) ? [`${b.node.path}: a CORS rule has the ID ${RULE_ID}, which the site's rule uses. Give it another ID.`] : []),
            ...(rules.length >= 100 ? [`${b.node.path}: it has ${rules.length} CORS rules, and S3 allows 100 including the site's rule.`] : []),
          ];
        }),
    });
  }
}
