---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

An Agent on an `openai-api` model (Ollama, vLLM, OpenAI, Bedrock Mantle) now runs every tool call when the model asks for several in one reply. Before, only the last one ran: the others were not executed, not saved as `tool-call` rows and not sent back to the model. The Agent now needs `@strands-agents/sdk` 1.30.0 or later, whose OpenAI chat adapter keeps every streamed tool call.
