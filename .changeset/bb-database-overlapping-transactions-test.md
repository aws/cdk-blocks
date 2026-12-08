---
'@aws-cdk-blocks/bb-database': patch
---

The local database is now tested with two transactions that overlap, in both orders: one rolls back while the other commits, and one commits while the other rolls back. Each transaction keeps only its own outcome. Behaviour is unchanged.
