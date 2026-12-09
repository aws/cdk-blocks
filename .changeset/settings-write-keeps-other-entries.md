---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-secret': patch
'@aws-cdk-blocks/admin-ui': patch
---
Saving one local setting no longer changes the other entries in `settings.json`. A local `Secret.put()` and the dashboard's local settings save now write only the edited entry, so values such as `-0`, `1e400` and integers above 2^53 in other entries keep their text. Adds `setJsonObjectEntry` to `@aws-cdk-blocks/core/bb-utils`.
