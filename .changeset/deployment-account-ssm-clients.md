---
"@aws-cdk-blocks/core": minor
"@aws-cdk-blocks/bb-database": patch
---

`npm run db` with `--stage`, `npm run sandbox:destroy` and `npm run deploy -- --wait-live` now use environment access keys before `AWS_PROFILE`, as CDK does; if you ran `connect --stage` with both set, run it again.
