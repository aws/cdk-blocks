---
'@aws-cdk-blocks/bb-tracer': patch
'@aws-cdk-blocks/bb-logger': patch
---

The local tracer and logger now behave like the deployed ones in three places. `addAnnotation` drops `NaN`, `Infinity` and object or array values with a warning, as X-Ray does. `getTraceId()` returns an id in X-Ray's `1-<8 hex>-<24 hex>` format instead of a UUID. Log entries written during a local trace carry its `traceId`, so correlation code can be tested without a deploy.
