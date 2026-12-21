---
'@aws-cdk-blocks/core': minor
'@aws-cdk-blocks/bb-app-setting': patch
'@aws-cdk-blocks/bb-secret': patch
'@aws-cdk-blocks/admin-ui': patch
---

Processes that write local settings at the same time (the dev server, a test run, a dashboard save) no longer lose each other's `AppSetting` and `Secret` values: every write now locks `.cdk-blocks/local/data/settings.json` while it changes it. This holds when `AppSetting`, `Secret` and the admin UI are all from this release or later, because earlier versions write without the lock. If another process holds the lock for more than 5 seconds, the write fails with a `MockDataLockError` that names the lock file, and nothing is written. `@aws-cdk-blocks/core/bb-utils` exports the shared `readLocalEntries()`, `updateLocalEntries()` and `seedLocalEntries()`.

**Removed from `@aws-cdk-blocks/core/bb-utils`:** `readMockJsonObject()`, `writeMockFileAtomic()` and `setJsonObjectEntry()`, which were never in a stable release. They write without the lock. Use `readLocalEntries()` and `updateLocalEntries()` instead.
