---
'@aws-cdk-blocks/bb-agent': minor
'aws-cdk-blocks': patch
---

A Bedrock `ModelConfig` takes `additionalRequestFields`, forwarded unchanged to Bedrock as the Converse `additionalModelRequestFields`. Use it to set model-specific options such as thinking and effort, for example `{ thinking: { type: 'disabled' }, output_config: { effort: 'low' } }` on Claude Haiku 5.5. On models that think by default, thinking tokens count toward `inferenceConfig.maxTokens`, so a small `maxTokens` could be used up before the reply; this lets an app turn thinking off or lower effort instead of raising the limit. Setting `additionalRequestFields` with a provider other than `bedrock` throws `AgentErrors.InvalidModelConfig`, which fails the turn.
