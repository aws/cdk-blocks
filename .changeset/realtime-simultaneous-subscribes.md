---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

Stop deployed Realtime subscribes from running for 3 seconds when several parts of a page subscribe to the same channel at the same moment. Each subscribe but the last waited for a record that the next one had already replaced, and ran until its time limit. All of them now finish as soon as `publish()` can find the subscription.
