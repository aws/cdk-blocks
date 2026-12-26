---
"@aws-cdk-blocks/bb-kv-store": patch
"aws-cdk-blocks": patch
---

`query` and `scan` of `KVStore`, and `scan` of `LegacyKVStore`, with a `limit` now make far fewer DynamoDB calls when they meet expired items that DynamoDB has not deleted yet; the entries, their order and the cursor are unchanged.
