---
'@aws-cdk-blocks/bb-file-bucket': patch
---

`put()` metadata values can now hold any Unicode text on AWS, such as `é` or `日本`, and `get()` returns them unchanged. Before, such a value worked locally, but on AWS the request failed with `SignatureDoesNotMatch` or `ERR_INVALID_CHAR`. The value is sent as an RFC 2047 encoded word, the form S3 uses for such text, and `get()` decodes a value stored in that form. `put()` also rejects metadata over 2 KB, control characters in values and invalid metadata keys with `ValidationFailed`, in both local dev and AWS. The local mock used to store them, while S3 or the SDK refused them.
