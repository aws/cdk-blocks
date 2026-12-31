---
'aws-cdk-blocks': minor
'@aws-cdk-blocks/bb-agent': patch
---

`aws-cdk-blocks` now exports what the Agent README uses, so an app that depends only on `aws-cdk-blocks` doesn't have to import `@aws-cdk-blocks/bb-agent`, which works only while npm hoists it and fails under pnpm or Yarn Plug'n'Play: the `InterruptError` class (for the headless approval loop), and the types `InterruptResponse`, `AgentStreamResult`, `JSONValue` and `BedrockGuardrail`, and, under Agent-prefixed names so the root doesn't claim generic names, `AgentMessage` (the Agent's `Message`), `AgentMessageMetadata` (`MessageMetadata`), `AgentConversation` (`Conversation`), `AgentInferenceConfig` (`InferenceConfig`) and `AgentConversationManagerConfig` (`ConversationManagerConfig`). A new `aws-cdk-blocks/agent-client` entry re-exports the Agent's chat client (`createChat`, `realtimeTransport`, the deprecated `useChat`, and their types) from `@aws-cdk-blocks/bb-agent/client`. The Agent README says where to import each name from in such an app.
