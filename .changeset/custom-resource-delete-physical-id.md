---
'@aws-cdk-blocks/bb-app-setting': patch
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A stack whose first deploy did not finish can now be deleted. When the create of an app with a secret `AppSetting`, or of a `Hosting` with a CloudFront front door, stopped before its `BlocksSecretsBulk` or `HostingCdnRouteStoreKeys` custom resource finished, CloudFormation gave that custom resource a generated physical ID. On the delete that followed, the custom resource answered with its own fixed ID, the provider rejected it ("DELETE: cannot change the physical resource ID"), and the stack stayed in `DELETE_FAILED` with the resources it could not delete. Both custom resources now answer an update or a delete with the ID CloudFormation sends, which is the ID they already used on every stack that deployed. After a create that never finished, `HostingCdnRouteStoreKeys` no longer fails the delete when it cannot remove its keys: the key value store is deleted with the stack. A stack that is already stuck this way still needs one `aws cloudformation delete-stack --retain-resources <logical ID>` on the stack that holds the custom resource, with the custom resource's full logical ID from the stack's events (for example `HostingCdnRouteStoreKeysB95A94D0`).
