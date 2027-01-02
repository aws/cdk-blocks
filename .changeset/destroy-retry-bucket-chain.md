---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

`npm run destroy` and `npm run sandbox:destroy` no longer give up on a stack with several full buckets that depend on each other. CloudFormation reports one such bucket per attempt, so a retry before which the destroy emptied a bucket for the first time no longer counts toward its two ordinary retries.
