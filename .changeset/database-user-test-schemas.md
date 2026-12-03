---
'@aws-cdk-blocks/bb-database': patch
---
Run user-scoped database tests in independently migrated schemas without starting a new local engine for each one. Tests that need a fresh session or separate role grants still use independent clusters. Database runtime behavior is unchanged.
