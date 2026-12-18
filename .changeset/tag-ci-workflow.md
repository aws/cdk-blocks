---
'@aws-cdk-blocks/core': patch
---

Stacks get a `blocks:workflow` tag set to the value of `CDK_BLOCKS_CI_WORKFLOW`, so CI cost can be split by workflow. The tag is left out when the variable is unset or isn't a valid tag value; templates are otherwise unchanged.
