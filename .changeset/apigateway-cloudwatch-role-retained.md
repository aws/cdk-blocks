---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

The API Gateway CloudWatch Logs role that `defaults.accessLogging` and Hosting's `serverOrigin.accessLogging` create (`BlocksApiGatewayCloudWatchRole`) is now retained when the stack is deleted or access logging is turned off, and so is its `AWS::ApiGateway::Account`. The region's API Gateway account setting is not reset when that resource is deleted, so it used to name a deleted role, and every other API in the region stopped logging until someone fixed the setting by hand. The setting now always names a role that exists. Each destroyed stack leaves one IAM role behind; delete it once no region's `aws apigateway get-account` names it. On an existing stack the update changes only the deletion policy: no resource is replaced and no logical id changes.
