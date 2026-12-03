---
'@aws-cdk-blocks/bb-auth': patch
---
Run Auth unit tests in separate working directories so test files can run in parallel without clearing each other’s local mock data. Fixture regeneration still runs serially.
