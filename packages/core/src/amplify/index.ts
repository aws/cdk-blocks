// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// `@aws-cdk-blocks/core/cdk/amplify`: hosting on AWS Amplify. Its own entry
// point because it needs aws-cdk-lib 2.279.0 or later (aws-amplifygen3),
// while the rest of the package supports older versions.
export {
	AmplifyHosting,
	type AmplifyHostingProps,
	type AmplifyPrescribedEnvironment,
	type OnExternalDeployment,
} from './amplify-hosting.js';
export { AMPLIFY_REGIONS } from './regions.js';
