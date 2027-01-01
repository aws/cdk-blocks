---
'@aws-cdk-blocks/bb-file-bucket': patch
---

The local FileBucket server now honors byte ranges regardless of capitalization. A request for `Range: Bytes=2-5` returns the same four bytes as `Range: bytes=2-5`.
