---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

When `npm run sandbox:destroy` retries, it now empties only the buckets that CloudFormation could not delete because they still hold objects. It no longer empties a bucket that the sandbox keeps (`removalPolicy: 'retain'`). It synthesizes the app once, into its own directory under `.cdk-blocks-sandbox/`, and while another command of the same checkout is synthesizing it waits for up to three minutes.
