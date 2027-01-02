---
'@aws-cdk-blocks/bb-agent': minor
'aws-cdk-blocks': patch
---

`ModelConfig.strictTools` turns on Bedrock strict tool decoding (forwarded to Strands' `BedrockModel`), so the model's tool-call arguments are constrained to each tool's input schema. Off by default; other providers ignore it.
