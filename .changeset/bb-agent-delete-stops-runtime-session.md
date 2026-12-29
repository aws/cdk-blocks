---
'@aws-cdk-blocks/bb-agent': patch
---

`deleteConversation()` now also ends the conversation's AgentCore runtime session, so its microVM no longer waits for the idle timeout. A turn still running in it stops without a final chunk.
