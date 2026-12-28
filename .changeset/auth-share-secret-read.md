---
'@aws-cdk-blocks/bb-auth': patch
---

`Auth` now reads its session secret once when many requests arrive before the first read has finished, for example on a container that has just started. Before, each of those requests made its own read, which could exceed the Systems Manager Parameter Store request limit when `secretsStore` is `'ssm'`. If the shared read fails, the requests waiting for it fail, and the next request reads again.
