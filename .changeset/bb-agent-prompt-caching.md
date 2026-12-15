---
"@aws-cdk-blocks/bb-agent": minor
---

Bedrock prompt caching is now on by default for the Claude models that Bedrock lists as supporting explicit caching, including every `BedrockModels` preset. Set `cacheConfig: false` on the model to turn it off. For an application inference profile backed by a cache-capable Anthropic model, set `cacheConfig: { strategy: 'anthropic' }`. Other Bedrock models, older Claude models included, are unchanged unless `cacheConfig` is set.
