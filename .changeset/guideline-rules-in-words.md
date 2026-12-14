---
'@aws-cdk-blocks/auth-common': patch
'@aws-cdk-blocks/bb-auth': patch
'@aws-cdk-blocks/bb-kv-store': patch
'@aws-cdk-blocks/bb-logger': patch
---

No change in behaviour. Doc comments in `@aws-cdk-blocks/bb-auth`, `@aws-cdk-blocks/bb-logger` and `@aws-cdk-blocks/auth-common` state their naming and `null`-return rules in words instead of citing a guideline number from a document that is no longer in the repository, and one design note in `@aws-cdk-blocks/bb-kv-store` gives its reason directly.
