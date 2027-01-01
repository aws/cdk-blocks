---
'@aws-cdk-blocks/core': minor
'aws-cdk-blocks': minor
---

The VPC that CDK Blocks creates when you use a container `Compute` without `defaults.vpc` no longer gets interface VPC endpoints. It always has a NAT gateway, which already reaches those services. An app with SQS, SSM, Secrets Manager and CloudWatch Logs endpoints in two AZs saves about $58 per month (us-east-1 list price). The free S3 and DynamoDB gateway endpoints stay. A VPC you pass in `defaults.vpc` doesn't change.

**On your next deploy, CloudFormation deletes the interface endpoints and their security group from existing stacks that use this VPC.** Calls that are open on an endpoint at that moment can fail and need a retry. An IAM or resource policy that names one of these endpoints in `aws:SourceVpce` stops matching.

The NAT gateway is in one AZ. If that AZ fails, compute in the other AZ can no longer reach SQS, SSM, Secrets Manager or CloudWatch Logs until it recovers. To avoid this, pass your own VPC with one NAT gateway per AZ (`natGateways: 2`). See `VPC.md`.
