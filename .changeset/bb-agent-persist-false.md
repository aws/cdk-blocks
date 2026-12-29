---
'@aws-cdk-blocks/bb-agent': minor
---

`stream()` accepts `persist: false`. The turn runs on the conversation's saved history and writes nothing back: no messages, no session update, and the conversation's `updatedAt` is left alone. Chunks and `complete()` work as usual, which suits a reply prepared ahead of time that may be thrown away. A turn that would pause for approval fails with `InvalidUsage`, because its session is not saved to resume from.
