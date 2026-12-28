---
"@aws-cdk-blocks/bb-agent": patch
"@aws-cdk-blocks/bb-app-setting": patch
"@aws-cdk-blocks/bb-async-job": patch
"@aws-cdk-blocks/bb-auth": patch
"@aws-cdk-blocks/bb-compute": patch
"@aws-cdk-blocks/bb-container-compute": patch
"@aws-cdk-blocks/bb-cron-job": patch
"@aws-cdk-blocks/bb-dashboard": patch
"@aws-cdk-blocks/bb-database": patch
"@aws-cdk-blocks/bb-email-client": patch
"@aws-cdk-blocks/bb-file-bucket": patch
"@aws-cdk-blocks/bb-knowledge-base": patch
"@aws-cdk-blocks/bb-kv-store": patch
"@aws-cdk-blocks/bb-lambda-compute": patch
"@aws-cdk-blocks/bb-logger": patch
"@aws-cdk-blocks/bb-metrics": patch
"@aws-cdk-blocks/bb-realtime": patch
"@aws-cdk-blocks/bb-secret": patch
"@aws-cdk-blocks/bb-tracer": patch
"@aws-cdk-blocks/create-block": patch
"aws-cdk-blocks": patch
---

An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.
