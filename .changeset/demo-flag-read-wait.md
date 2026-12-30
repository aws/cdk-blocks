---
"@aws-cdk-blocks/create-blocks-app": patch
---

The `demo` template's AppSetting test now waits up to 15 seconds for the new flag value. When you run the tests against a deployed app, a read right after the write may return the old value.
