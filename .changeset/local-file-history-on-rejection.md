---
'@aws-cdk-blocks/bb-file-bucket': patch
---

The local FileBucket mock now checks for metadata path conflicts before saving a version. A rejected upload with a metadata filename that is too long or occupied by a directory no longer appears in version history.
