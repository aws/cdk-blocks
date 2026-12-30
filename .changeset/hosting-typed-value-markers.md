---
'@aws-cdk-blocks/hosting': minor
'aws-cdk-blocks': minor
---

`getSecret()` and `getConfig()` accept the marker that `secret()` or `config()` returns, not only its key: `await getConfig(featureFlags)`. The type comes from the marker, so no `hosting-typegen` run is needed, and with a schema the value is parsed and validated on each read, also in local development. Reads by string key work as before.
