// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Imported by the infra (cdk-blocks/index.cdk.ts) and by the SSR route. Not from
// `aws-cdk-blocks/cdk`: that would pull the CDK into the SSR runtime bundle.
import { config, secret } from '@aws-cdk-blocks/hosting';

export const demoSecret = secret('DEMO_SECRET');
export const demoConfig = config('DEMO_CONFIG');
