---
"@aws-cdk-blocks/bb-agent": minor
"@aws-cdk-blocks/bb-code-sandbox": minor
"aws-cdk-blocks": minor
---

`Agent` takes a `skills` option that gives the model [Agent Skills](https://agentskills.io) from a folder in the project, checked and shipped at synth, with an optional `skills.scripts` that runs a skill's scripts in `CodeSandbox` sessions, and `CodeSandbox.isolation()` reports whether local commands are isolated.
