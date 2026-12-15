---
"@aws-cdk-blocks/bb-agent": minor
---

Enable Bedrock prompt caching with `cacheConfig: { strategy: 'auto' }` on an Agent model. For application inference profiles backed by cache-capable Anthropic models, use `'anthropic'` to skip model detection. Caching remains off unless configured.
