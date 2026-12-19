---
'@aws-cdk-blocks/bb-file-bucket': patch
---

`FileBucket.deleteBatch()` now throws `FileBucketErrors.BatchIncomplete` when S3 reports individual deletion failures in an HTTP 200 response. Successful deletions remain applied and the method stops before sending subsequent chunks.
