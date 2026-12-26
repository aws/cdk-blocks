// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { ScopeParent } from '../../common/index.js';
import { BuildingBlockScope } from '../index.js';

// Requires a VPC without initializing one, so create() derives it at finalize.
export default function (scope: ScopeParent) {
	new BuildingBlockScope('needs-vpc', {
		parent: scope,
		vpc: { requiresVpc: true, interfaceEndpoints: [ec2.InterfaceVpcEndpointAwsService.SQS] },
	});
}
