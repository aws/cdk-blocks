---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

A fallback list in `model.deployed` or `model.local` now falls back when the selected model refuses the call itself (HTTP 401 or 403, or a Bedrock model-access refusal such as missing Anthropic use-case details), not only when it fails its health check. The turn's first model call is retried on the next candidate that passes its health check, as long as the turn has not streamed any text or run any tool yet, so nothing is saved, published or run twice. A refusal later in the turn, or on `resume()`, still fails the turn, and a refusal never falls back to the canned provider.
