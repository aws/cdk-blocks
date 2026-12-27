// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Re-exported so `Pipeline` users can import the marker helpers from this package.
export {
  type ConfigValue,
  config,
  isConfig,
  isManagedValue,
  isSecret,
  type ManagedValue,
  type SecretValue,
  secret,
  type ValueKind,
} from '@aws-cdk-blocks/hosting';
export { __PIPELINE_STAGE_SCOPE__ } from './constants.js';
export type { DeployStageProps } from './pipeline-construct.js';
export { DeployStage, Pipeline } from './pipeline-construct.js';
export type {
  BranchConfig,
  PipelineProps,
  PipelineSourceConfig,
  PipelineStageConfig,
  PipelineSynthConfig,
  PostStageContext,
} from './types.js';
