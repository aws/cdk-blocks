---
"@aws-cdk-blocks/bb-agent": minor
---

Bedrock prompt caching is now on by default for Anthropic Claude models, including every `BedrockModels` preset. Set `cacheConfig: false` on the model to turn it off. For an application inference profile backed by a cache-capable Anthropic model, set `cacheConfig: { strategy: 'anthropic' }` to skip model detection. Other Bedrock models are unchanged unless `cacheConfig` is set.
