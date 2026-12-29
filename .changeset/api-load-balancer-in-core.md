---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/bb-container-compute": patch
"aws-cdk-blocks": patch
---

The container compute's API load balancer, listener and path rules are now built by core, one load balancer per compute kind, with the same resources and logical IDs as before.
