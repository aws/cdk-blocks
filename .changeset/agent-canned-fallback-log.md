---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

Locally, when no `model.local` model passes its health check (an Ollama that isn't running, a wrong port or API key), the Agent now logs one `error` line naming the models it tried before the implicit canned provider answers. The default logger prints it, so canned answers no longer appear without a word. The README also no longer calls `zod` a peer dependency: `@aws-cdk-blocks/bb-agent` depends on `zod` ^4 itself, so an app that writes tool schemas imports `z` from its own zod 4.
