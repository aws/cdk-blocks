---
"@aws-cdk-blocks/core": minor
"aws-cdk-blocks": minor
---

`npm run deploy` stops before it deploys when a VPC endpoint that CDK Blocks created would get another logical id than in the deployed stack and conflict with the deployed one, and prints the entries that keep the deployed id. A stack it can't read is not checked and doesn't stop the deploy. For `cdk deploy`, synth prints the info `blocks:vpc:endpoint-ids` with a link to the steps in `VPC.md`.
