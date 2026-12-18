// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The commercial Regions where CloudFormation has the `AWS::AmplifyGen3::*`
 * resource types, which `ManagedHosting` deploys. Taken on 2026-12-14 by
 * running `aws cloudformation describe-type --type RESOURCE --type-name
 * AWS::AmplifyGen3::App` in every Region: these returned the type, the other
 * default Regions returned TypeNotFoundException. Opt-in Regions weren't
 * checked. Add a Region here when Amplify launches there.
 */
export const AMPLIFY_REGIONS: readonly string[] = Object.freeze([
	'ap-northeast-1',
	'ap-south-1',
	'ap-southeast-2',
	'eu-north-1',
	'eu-west-1',
	'eu-west-2',
	'us-east-1',
	'us-east-2',
	'us-west-2',
]);

/** Context key that turns the Region check off, for a Region Amplify launched in after this release. */
export const SKIP_REGION_CHECK_CONTEXT = '@aws-cdk-blocks/core:amplifySkipRegionCheck';
