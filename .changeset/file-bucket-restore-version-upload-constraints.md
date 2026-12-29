---
'@aws-cdk-blocks/bb-file-bucket': patch
---

The local `FileBucket` mock no longer applies the bucket's current `allowedContentTypes` / `maxUploadBytes` upload constraints to `restoreVersion()`. Restoring a version stored before the constraints were lowered now works locally, matching the AWS runtime's CopyObject; the constraints still apply to new uploads.
