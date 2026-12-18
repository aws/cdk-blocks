---
"@aws-cdk-blocks/bb-async-job": patch
"aws-cdk-blocks": patch
---

`AsyncJob.submit()` and `submitBatch()` now validate serialized payloads against the Unicode characters SQS accepts and throw `AsyncJobErrors.ValidationFailed` for unsupported characters in local development and on AWS.
