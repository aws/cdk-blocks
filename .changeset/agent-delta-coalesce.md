---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

`Agent` with `streamingMode: 'token'` no longer falls behind the model when publishing is slower than the model: text that arrives while a publish is under way goes out together in the next `text-delta` chunk.
