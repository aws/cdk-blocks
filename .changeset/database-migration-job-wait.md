---
"@aws-cdk-blocks/bb-database": patch
"aws-cdk-blocks": patch
---

Deploying `Database` migrations to Aurora DSQL is faster: the first migration invocation checks index and validation jobs every second for up to two minutes, instead of leaving each job to a 30-second poll. The waits for a long job still add up to 55 minutes at most, not counting the time of the statements and of each poll.
