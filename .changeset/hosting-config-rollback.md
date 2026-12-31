---
"@aws-cdk-blocks/hosting": patch
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
---

Hosting leaves the runtime config placeholder out of the static asset archive so a rollback cannot upload it over the resolved config.
