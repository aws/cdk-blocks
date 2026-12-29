---
'@aws-cdk-blocks/bb-agent': minor
---

Added `agent.stopSession(conversationId, { userId })`. It ends the conversation's AgentCore runtime session, so a short-lived conversation's microVM is released at once instead of idling until AgentCore's timeout. The conversation and its history are kept, and the next `stream()` on it starts a new session. It checks ownership like `stream()` and does nothing locally. The agent's runtime role is now also granted `bedrock-agentcore:StopRuntimeSession`.
