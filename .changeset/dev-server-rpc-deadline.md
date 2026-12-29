---
"@aws-cdk-blocks/core": patch
---

The dev server now applies the deployed 28 s handler deadline to API calls on a serverless compute: a slower call gets the same 504 `HandlerTimeoutError`, and `context.request.signal` aborts. The deadline is off while the Node.js inspector is open, so breakpoints still work. The dev server also warns when a response, with its quotes escaped as Lambda sends it, exceeds the 6 MB payload limit, which fails with a 502 once deployed.
