---
"@aws-cdk-blocks/core": minor
"@aws-cdk-blocks/bb-compute": minor
"@aws-cdk-blocks/bb-eks-compute": minor
"@aws-cdk-blocks/bb-async-job": minor
"@aws-cdk-blocks/bb-cron-job": patch
"aws-cdk-blocks": minor
---

Add `type: 'kubernetes'` to `Compute`, which runs a workload as pods on an EKS Auto Mode cluster the backend creates (install `@aws-cdk/lambda-layer-kubectl-v35` to use it).
