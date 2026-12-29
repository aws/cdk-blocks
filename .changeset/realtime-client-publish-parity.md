---
"@aws-cdk-blocks/bb-realtime": patch
---

A deployed Realtime connection that sends a `publish` message now gets the same `error` frame the local server returns, instead of no reply. The README now states that ordering is guaranteed only between publishes awaited one after another.
