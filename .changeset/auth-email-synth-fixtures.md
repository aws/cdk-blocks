---
'@aws-cdk-blocks/bb-auth': patch
---
Reuse the default-sender and SES-sender templates in Auth's email configuration and upgrade tests. This removes two duplicate CDK synths without changing the block's runtime or synthesized infrastructure.
