---
"@aws-cdk-blocks/bb-agent": minor
"aws-cdk-blocks": patch
---

Agent `done` chunks and saved assistant messages now include the final model call's `stopReason` when available. When Strands throws `MaxTokensError`, the `error` chunk and saved message metadata report `maxTokens` and `complete()` still rejects.
