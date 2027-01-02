---
'@aws-cdk-blocks/bb-kv-store': patch
---

Local mock: `increment` and `LegacyKVStore.put` now size items by DynamoDB's rules, like `put` and `appendToList`. Before, they measured the item's JSON text, so an item that DynamoDB accepts could fail locally with `ItemTooLarge`, and an item that DynamoDB rejects could pass locally.
