---
'aws-cdk-blocks': patch
'@aws-cdk-blocks/core': patch
---

Generated Realtime clients resolve middleware through the app's `aws-cdk-blocks` dependency in non-hoisted installs. Regenerate an existing client after upgrading.
