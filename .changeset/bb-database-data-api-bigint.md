---
'@aws-cdk-blocks/bb-database': patch
---

Through the RDS Data API, a bigint beyond ±2^53 now comes back as a BigInt instead of a rounded number, as it does locally.
