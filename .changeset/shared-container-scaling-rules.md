---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/bb-container-compute": patch
---

The container compute's scaling checks and default strategy now come from core so every container-based compute applies the same rules, with no change to what a container compute deploys or the errors it reports.
