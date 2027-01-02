---
'@aws-cdk-blocks/bb-agent': minor
'aws-cdk-blocks': patch
---

New Agent option `scopeModelAccess`. With `scopeModelAccess: true`, the Agent's Bedrock grant covers only the models it is configured with (`model.deployed`, every fallback candidate, or `BedrockModels.BALANCED` by default), instead of every foundation model and inference profile in every Region. A system-defined inference profile (`global.…`, `us.…`, `eu.…`) is granted in the stack's account and Region, together with the foundation model it routes to in every Region it can route to. A model id the grant can't be scoped to at synth (a token, an application inference profile, or a provisioned, custom or imported model) keeps the wildcard, with an info annotation. The grant is on the shared execution role, so code of your own that calls Bedrock through it can then only invoke the agents' models. Without the option the grant is unchanged, and synth now reports it as an info annotation.
