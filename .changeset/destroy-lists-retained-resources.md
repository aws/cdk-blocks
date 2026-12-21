---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

`npm run destroy` now lists the resources it leaves behind. A production stack keeps its data on purpose (`removalPolicy: RETAIN`, deletion protection), but the destroy used to end with only "Production stack destroyed!". It now prints each retained resource with its type and name, and the commands to delete one you no longer need, for example turning off a table's deletion protection before deleting it.
