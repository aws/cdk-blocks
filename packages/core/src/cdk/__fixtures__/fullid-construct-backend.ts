// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Test fixture: a child Scope that embeds its `fullId` directly into a CDK
 * construct ID.
 *
 * Construct IDs may not contain unresolved tokens, and a nested stack's name
 * (e.g. Amplify Gen2's `backend.createStack('blocks')`) is one. Importing this
 * module builds a construct whose ID is `${this.fullId}Marker`, so the import
 * throws at synth if `fullId` carries a token.
 */
import * as cdk from 'aws-cdk-lib';
import { Scope } from '../index.js';
import type { ScopeParent } from '../../common/index.js';

class FullIdConstructBlock extends Scope {
  constructor(scope: ScopeParent, id: string) {
    super(id, { parent: scope });
    const stack = cdk.Stack.of(this);
    // Use fullId as a construct ID, the same way real Building Blocks do.
    new cdk.CfnResource(stack, `${this.fullId}Marker`, {
      type: 'AWS::CloudFormation::WaitConditionHandle',
    });
  }
}

const parent = (globalThis as any).CURRENT_BLOCKS_STACK;
new FullIdConstructBlock(parent, 'db');
