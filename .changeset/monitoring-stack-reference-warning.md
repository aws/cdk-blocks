---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

`Hosting` in an app outside us-east-1 no longer shows aws-cdk-lib's `@aws-cdk/core:crossStackReferencesDefaultStrong` warning with aws-cdk-lib 2.280.0 or later. The warning was about the reference from Hosting's us-east-1 monitoring stack to the app stack, whose strength Hosting already sets. The synthesized templates don't change.
