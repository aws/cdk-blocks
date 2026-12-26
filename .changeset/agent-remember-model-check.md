---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

An agent with a single Bedrock model no longer asks Bedrock whether the model exists before every turn. The running agent process remembers that the check passed, so later turns of a warm conversation start sooner and a throttled check no longer fails them. A failed check is never remembered, and a turn that fails makes the next one check again. If Bedrock reports that the model no longer exists after its check passed, that turn still fails with `AgentErrors.ModelUnavailable`. A list of fallback models and `openai-api` models are still checked before every turn.
