---
'@aws-cdk-blocks/bb-kv-store': patch
---

The package builds from source on a Windows checkout again. Its README snippet check, part of the build, now reads `README.md` with LF line endings on every platform, so the CRLF line endings of a Windows checkout no longer fail the build with "found 0 `typescript` blocks in README.md". No runtime change.
