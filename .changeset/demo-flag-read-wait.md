---
"@aws-cdk-blocks/create-blocks-app": patch
---

The `demo` template's AppSetting and Secret tests now wait up to 15 seconds for each value they wrote. When you run the tests against a deployed app, a read right after the write may return the old value. The Secret test can still fail on an old value, because the app caches each secret value it reads for 5 minutes.
