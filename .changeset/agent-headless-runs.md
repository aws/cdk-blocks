---
'@aws-cdk-blocks/bb-agent': minor
'aws-cdk-blocks': patch
---

`Agent` gets opt-in durable headless runs: with the new `runs` option, `submit()` starts a turn that nobody streams, scoped to an optional `owner` and retried on a resubmit after an infrastructure failure, checked by an optional `runs.checkOutput` that can mark a finished run as failed, and `getRun()`, `cancelRun()` and `listRuns()` read, stop or list runs from any request.
