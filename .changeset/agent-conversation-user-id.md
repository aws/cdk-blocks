---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

`Agent.createConversationId()` now throws `AgentErrors.InvalidUsage` for a `userId` of `.` or `..`, or one with an unpaired surrogate, before it writes the conversation record. `stream()`, `resume()` and `getChannel()` already refused those ids, so the conversation it created could never be used. Locally and on AWS alike. `listConversations()` and `deleteConversation()` still accept them, so a record written before this change can be listed and deleted.
