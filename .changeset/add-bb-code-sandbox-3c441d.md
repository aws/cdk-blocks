---
"@aws-cdk-blocks/bb-code-sandbox": minor
"aws-cdk-blocks": minor
---

Add the `CodeSandbox` Building Block, which runs untrusted commands and files in isolated, short-lived Amazon Bedrock AgentCore Code Interpreter sessions with no network by default, gives an `Agent` tools to work in them and sandboxes local commands when the optional `@anthropic-ai/sandbox-runtime` package is installed, and re-export it from `aws-cdk-blocks`.
