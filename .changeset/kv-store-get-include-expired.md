---
'@aws-cdk-blocks/bb-kv-store': minor
'aws-cdk-blocks': patch
---

`KVStore.get()` takes a new `includeExpired` option that returns an item whose expiry has passed but which DynamoDB has not deleted yet.
