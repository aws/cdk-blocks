---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

`KVStore` now rejects an index name that DynamoDB doesn't accept (3 to 255 characters, each a letter, a digit, `_`, `-` or `.`). The constructor throws `KVStoreErrors.InvalidQuery`, naming the store, the index and the rule, both locally and at synth. Before, such a name worked locally and passed synth, and the deploy then failed minutes in.
