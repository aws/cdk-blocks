// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Re-export the Agent's client API from `@aws-cdk-blocks/bb-agent/client`: `createChat` and
// `realtimeTransport` for a chat UI (plus the deprecated `useChat`) and their types, so an app that
// depends only on `aws-cdk-blocks` can import them without declaring the Agent package itself.
export * from '@aws-cdk-blocks/bb-agent/client';
