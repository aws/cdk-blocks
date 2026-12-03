---
'@aws-cdk-blocks/bb-auth': patch
---
Reduce Auth property-snapshot test startup by synthesizing multiple configurations in one CDK process. Each configuration keeps its own app and stack, and filtered tests still synthesize on demand.
