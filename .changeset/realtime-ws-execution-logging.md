---
'@aws-cdk-blocks/bb-realtime': patch
'aws-cdk-blocks': patch
---

With `defaults.accessLogging` on, the Realtime WebSocket stage now also has execution logging at `INFO`, next to its JSON access logs. Data trace stays off, so message bodies are not logged. It uses the account-level API Gateway CloudWatch Logs role the access logs already need, so no second `AWS::ApiGateway::Account` is created. The block also creates the execution log group (`API-Gateway-Execution-Logs_{apiId}/rt`) with the stack's log retention and removal policy, instead of leaving API Gateway to create it with no expiry outside the stack. With `accessLogging` off (the default in both presets) nothing changes.
