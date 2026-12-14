---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/bb-async-job": patch
"@aws-cdk-blocks/bb-cron-job": patch
"@aws-cdk-blocks/bb-container-compute": patch
---

`AsyncJob` and `CronJob` now deliver through a queue to any compute that drains its own queues, instead of checking for the container compute by name, with no change to what a container or Lambda compute deploys, and `AsyncJob` and `CronJob` no longer install the container compute package.
