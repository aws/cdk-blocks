---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

A custom interrupt's `response` now reaches the tool as the value passed to `Agent.resume()`. `interrupt<T>()` is typed to return `T`, but `resume()` passed every response on as `String(response)`, so an object arrived in the handler as `"[object Object]"`, and a number or boolean as its string. A string response is unchanged, and so are `approved` and `trust` answers (`'yes'`, `'no'`, `'trust'`). The `approval` row of an object or array response now holds its JSON text instead of `"[object Object]"`.

The AgentCore Runtime request carries such a response twice: as the string it always carried, and as JSON in a new optional `responseJson` field. While a deploy rolls out, a runtime of the earlier version ignores the new field and passes the string, as before; a request from an earlier caller has no `responseJson`, and the runtime passes its string.
