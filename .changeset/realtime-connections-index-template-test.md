---
"@aws-cdk-blocks/bb-realtime": patch
---

A test now pins the CloudFormation of the connections table and its index custom resource to the template from before `KVStore` had `indexProvisioning`, so an upgrade leaves a deployed connections table unchanged. Behaviour is unchanged.
