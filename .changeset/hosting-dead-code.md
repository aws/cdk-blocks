---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Removed internal hosting code that never ran or that nothing read, and corrected comments that did not match the code. Behaviour, the public API and the synthesized CloudFormation templates are unchanged.
