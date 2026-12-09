---
"@aws-cdk-blocks/bb-kv-store": minor
"aws-cdk-blocks": patch
---

`KVStore` has a new option, `indexProvisioning: 'incremental' | 'with-table'`, that sets how the indexes of a store are created on AWS.

- `'incremental'` (the default) is the behaviour so far: the table is created without its indexes, and a custom resource adds each index after the table exists, one at a time. The synthesized template is unchanged, so a deployed store, including the connections store of `Realtime`, upgrades with no change to its table.
- `'with-table'` declares the indexes on the `AWS::DynamoDB::Table` resource, so CloudFormation creates them together with the table, and the store has no GSI custom resource.

Set `'with-table'` only on a store whose table does not exist yet. Switching a deployed store between the two modes is not supported. With `'with-table'`, later index changes are CloudFormation updates of the table, which accept one index creation or deletion per deploy, so a deploy that adds or removes two indexes fails and rolls back. The synth fails for an unknown `indexProvisioning` value, and for `indexProvisioning` together with `table: KVStore.fromExisting(...)`.
