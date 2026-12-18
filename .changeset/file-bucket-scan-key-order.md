---
"@aws-cdk-blocks/bb-file-bucket": patch
"aws-cdk-blocks": patch
---

`FileBucket.scan()` in local development now lists keys in UTF-8 byte order, matching a general-purpose S3 bucket.
