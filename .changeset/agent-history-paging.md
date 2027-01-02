---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

`agent.getConversation(id, { userId, limit })` and `agent.getPendingInterrupts()` no longer read up to 1 MB of a long conversation from DynamoDB to return a few messages, so opening or reconnecting to one uses less read capacity.
