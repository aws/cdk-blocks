---
"@aws-cdk-blocks/bb-database": patch
"aws-cdk-blocks": patch
---

Deploying `Database` migrations to Aurora DSQL is faster: the first migration invocation checks index and validation jobs every second for up to two minutes, instead of leaving each job to a 30-second poll. The time limit for a long job is still 55 minutes in all.
