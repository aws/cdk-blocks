---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

When saving a message or publishing a chunk fails in the middle of an Agent turn, the turn now stops the model loop before it reports the failure. The loop used to keep going after the turn had failed, calling the model again and running tools again, so a tool with side effects could run twice. A tool result too large to store in the conversation history (over 256 KiB) no longer fails the turn: its `tool-result` row keeps the start of the output and its size.
