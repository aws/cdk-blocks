---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

`agent.stream()` and `agent.resume()` no longer hang on AWS after a process has started more than 50 turns. Each turn kept its connection to the AgentCore Runtime in use until the service closed it, and the AWS SDK allows 50 per client. The connection is now closed when the runtime's response ends, or after 5 seconds if it does not end. Each turn still opens a new connection, including the TLS handshake.
