---
"@aws-cdk-blocks/bb-kv-store": patch
"aws-cdk-blocks": patch
---

`query` and `scan` of `KVStore`, and `scan` of `LegacyKVStore`, with a `limit` now make far fewer DynamoDB calls when they meet many expired items that DynamoDB has not deleted yet. Such a read can use more read units than before, because its last page can read up to 1 MB of items past the last entry; the increase is largest when live items are larger than the expired ones. A caller that pauses between entries can also get more entries that were deleted or expired after they were read. For the same stored items, the entries, their order and the cursor are unchanged.
