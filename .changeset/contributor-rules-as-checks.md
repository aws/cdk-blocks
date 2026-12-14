---
'@aws-cdk-blocks/bb-realtime': patch
'@aws-cdk-blocks/bb-knowledge-base': patch
'@aws-cdk-blocks/admin-ui': patch
'aws-cdk-blocks': patch
---

No change in behaviour. The Realtime client middleware names its connection error through `RealtimeErrors.ConnectionFailed` instead of a string with the same value, and two design notes no longer cite files that do not exist.
