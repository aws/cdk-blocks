---
'@aws-cdk-blocks/bb-kv-store': patch
---

The package builds on a Windows checkout again. Its README snippet check read `README.md` with the CRLF line endings Windows gives it, found none of its `typescript` blocks, and failed the build with "found 0 `typescript` blocks in README.md". The build and the generated `readme.generated.test.ts` now read the README with LF line endings on every platform. The package's runtime code is unchanged.
