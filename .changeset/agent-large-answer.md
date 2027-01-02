---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

An Agent answer longer than about 128 KiB no longer fails the turn after the model finished. Text that would make a chunk larger than Realtime's message limit is published as several consecutive `text-delta` chunks, and the live `done` chunk then leaves `text` out; `complete()` still resolves with the full text, and `useChat` and `createChat` show the text the deltas built.
