---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

`@aws-cdk-blocks/bb-agent` now depends on `@aws-sdk/client-s3`, which the Strands S3 session storage it loads imports. Before, loading the deployed entry failed with `Cannot find package '@aws-sdk/client-s3'` in an install that does not hoist the package, such as pnpm or `npm install --install-strategy=nested`.
