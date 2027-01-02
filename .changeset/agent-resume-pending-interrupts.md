---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

`Agent.resume()` answers only the interrupts the conversation is paused on. The resumed turn checks the answers against the restored session and is refused, running nothing, when a response names an unknown or stale interrupt id, an interrupt an earlier `resume()` already answered, or when another `resume()` of the conversation is still running. Before, two `resume()` calls for one approval (two tabs, a double click) ran the approved tool twice, and a wrong id failed the turn with `Internal error` and hid the real approval from `getPendingInterrupts()`. A new message sent while the conversation waits for an approval is refused the same way, instead of failing with `Internal error`. A refused turn saves no row, so the interrupt stays pending; `complete()` rejects with `StreamFailed`, whose message starts with `InterruptRequiredException` and names the pending interrupts.

When `resume()` throws because its turn was not sent, it now deletes the approvals it saved, so the interrupt stays pending and can be answered again. After a `StreamFailed` for a turn the AgentCore Runtime did not acknowledge, the approvals stay, because that turn may be running.
