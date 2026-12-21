---
"@aws-cdk-blocks/create-blocks-app": patch
---

Fix `TS2742` when pnpm-installed apps emit declarations by annotating the generated `blocksStack` export with its public type.
