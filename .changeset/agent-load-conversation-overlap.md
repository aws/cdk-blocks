---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

fix(bb-agent): a superseded `loadConversation()` no longer shows its data under another conversation

`loadConversation()` of `createChat` and `useChat` applied its history and pending interrupts whenever they arrived. If the user opened conversation A and then conversation B (or called `newConversation()`) before A's requests returned, and A's responses arrived last, the chat showed A's messages and offered A's pending approval while B was the open conversation. Approving it sent the resume to B. In `useChat`, the overlapping loads also left a Realtime subscription open that `destroy()` did not close.

A load now drops its result when a later `loadConversation()`, `newConversation()` or `destroy()` was called while it was in flight. Its promise resolves at once, whether its own requests then succeed, fail or never answer; a load that is still the current one rejects on a failed request as before. `useChat` also closes the subscription that load opened, even if it is still waiting to be confirmed, and ignores events from it.
