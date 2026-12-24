---
"@aws-cdk-blocks/core": patch
---

The `compute` option of `ApiNamespace` and `Scope` is now typed with the exported `ComputeType` instead of a copy of its values, which accept the same values as before.
