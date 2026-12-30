---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

The local KVStore mock now rolls back failed deletes, increments, list appends and batch writes. A later successful write no longer persists the rejected change.
