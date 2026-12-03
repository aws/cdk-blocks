---
'aws-cdk-blocks': patch
---
Capture and verify delegated CLI output in the help-safety tests so secret and config result messages cannot corrupt Node's test reporter. CLI behavior is unchanged.
