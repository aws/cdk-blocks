---
"@aws-cdk-blocks/core": patch
---

The synth-time service-principal trust check now accepts an unconditioned `ec2.amazonaws.com` trust on a role that an `AWS::EKS::Cluster` in the same stack names as its Auto Mode node role.
