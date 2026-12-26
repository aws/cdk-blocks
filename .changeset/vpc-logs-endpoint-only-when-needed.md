---
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-container-compute': patch
'aws-cdk-blocks': patch
---

A stack no longer gets a CloudWatch Logs interface endpoint when your app creates the VPC it passes in `defaults.vpc`, every subnet the runtime uses has a default route to a NAT gateway, and the app has no container compute. Lambda delivers a function's logs outside your VPC, so the endpoint wasn't needed for them. This saves about $14.60 a month with two Availability Zones in us-east-1. Every other stack keeps the endpoint and saves nothing, including every stack with an imported VPC (`fromLookup` or `fromVpcAttributes`).

**The next deploy deletes that endpoint from an existing stack** that meets those conditions, and also the `BlocksVpcEndpointSg` security group if no other interface endpoint is left. Your functions' logs keep arriving. Code in the VPC that calls the CloudWatch Logs API itself, such as the Lambda Insights extension, then goes through the NAT gateway. If you need the private route, for example because a policy checks `aws:SourceVpce`, create a CloudWatch Logs interface endpoint in your VPC after that deploy.
