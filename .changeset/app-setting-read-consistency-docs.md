---
"@aws-cdk-blocks/bb-app-setting": patch
---

The `AppSetting` documentation no longer says that reads on AWS are strongly consistent. The SSM API reference states no read-after-write guarantee, so a `get()` right after a `put()` may return the previous value. Code that needs the new value at once should use the one it passed to `put()`. Behavior is unchanged.
