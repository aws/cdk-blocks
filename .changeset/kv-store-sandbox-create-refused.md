---
'@aws-cdk-blocks/bb-kv-store': patch
'aws-cdk-blocks': patch
---

In a sandbox, a KVStore index change that DynamoDB refuses no longer leaves the stack without its table. The index manager now checks index names before it deletes the table, retries `CreateTable` while the account has too many table operations running, and, if DynamoDB still refuses the new table, creates the table again with its previous indexes and settings and writes its items back before it fails. The next deploy with corrected indexes then works.
