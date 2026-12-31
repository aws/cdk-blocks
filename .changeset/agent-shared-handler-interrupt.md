---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

On an `inferenceOnly` `Agent` with `sessionScope: 'shared'`, a tool handler that calls its `interrupt()` argument now fails the turn with `AgentErrors.InvalidModelConfig` in its message, naming the tool. Before, the turn paused for an answer that no `resume()` could give, because `resume()` is refused on a shared session. The tool call ends with an error result, nothing runs after it, and `complete()` rejects with `AgentErrors.StreamFailed`. The constructor already refused `needsApproval` and `interrupt` on such an agent.
