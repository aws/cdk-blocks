---
'@aws-cdk-blocks/bb-agent': minor
---

Added `agent.appendMessages(conversationId, messages, { userId })`. It adds text messages to the end of a conversation as if a turn had produced them: they appear in `getConversation()` and the model sees them on the next turn. Together with `stream(..., { persist: false })` it keeps a reply that was prepared ahead of time. The messages alternate between user and assistant and end with the assistant, and a conversation that ends on a user message is refused. It checks ownership like `stream()`.
