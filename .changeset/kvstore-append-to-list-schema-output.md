---
"@aws-cdk-blocks/bb-kv-store": patch
"aws-cdk-blocks": patch
---

`KVStore.appendToList()` now returns the list reconciled with the schema as `get()` returns it, so a schema that transforms its input gives the list of its output type.
