---
"@aws-cdk-blocks/bb-app-setting": patch
"aws-cdk-blocks": patch
---

`AppSetting.put()` now rejects double-brace expressions (`{{...}}`) with `AppSettingErrors.ValidationFailed` in local development and on AWS, matching Parameter Store's value restriction.
