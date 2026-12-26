---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

`npm run dev` no longer loads the TypeScript compiler on every backend save to look for `secret()` and `config()` calls when the source text shows there are none. An app whose code contains a backslash, or uses the word `secret` or `config` next to a CDK Blocks import, is still parsed. The generated types are the same. When no file needs parsing, `npm run typegen`, with or without `--check`, also no longer fails if `typescript` is not installed.
