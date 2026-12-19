---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

fix(bb-agent): `createChat` stops a turn that `newConversation()` or `destroy()` abandons while it is starting

`chat.sendMessage()` creates the conversation, subscribes, and submits the turn, one awaited step after the other. Calling `chat.newConversation()` or `chat.destroy()` during one of those steps did not stop the turn:

- The conversation the abandoned turn created became the current one, so the next message went to it.
- The turn was still submitted to the backend, although its subscription was already closed.
- `loading` stayed `true`, so the next `sendMessage()` resolved `false` and that message was dropped. When the subscription was never confirmed, `loading` never cleared and the pending `sendMessage()` promise never settled.
- After `destroy()`, the turn still opened a subscription that nothing closed, was submitted, and a late failure fired `onLoadingChange`, `onMessagesChange` and `onError`.

`newConversation()` now clears `loading` itself, so a `sendMessage()` called right after it is accepted. An abandoned turn stops at the step it is in: it does not set the conversation id, open a subscription, submit, report chunks or errors, or change `loading`, and its `sendMessage()` promise resolves `true`. A turn that ends also no longer clears the `loading` of the turn that follows it, for example a resume sent from `onInterrupt`. A turn the backend had already accepted is not cancelled.
