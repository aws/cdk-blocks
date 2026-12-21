---
'@aws-cdk-blocks/core': minor
'@aws-cdk-blocks/bb-app-setting': patch
---

`AppSetting.put()` accepts and refuses the same values locally and on AWS. A value with a double-brace expression (`{{...}}`) and a `secret: true` value of more than 4,096 characters now fail locally too, and on AWS both throw `AppSettingErrors.ValidationFailed` instead of the raw SSM error, so `isBlocksError()` matches on the server and the client. The size limit of a non-secret value counts characters as SSM does, not UTF-8 bytes, so multibyte text of up to 4,096 characters is accepted. `@aws-cdk-blocks/core/bb-utils` exports `readLocalEntryJson()`.
