---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

`Agent.stream()`, `resume()` and `getChannel()` now throw `AgentErrors.InvalidUsage` for a `channelId` whose Realtime channel path is over Realtime's limit of 1,024 bytes. `stream()` used to accept it, save the message and run the model, and the turn then failed on its first publish with nothing reaching a subscriber.
