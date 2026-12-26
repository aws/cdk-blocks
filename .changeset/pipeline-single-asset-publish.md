---
'@aws-cdk-blocks/pipeline': patch
'aws-cdk-blocks': patch
---

`Pipeline` now publishes all file assets in one CodeBuild job, and all Docker image assets in a second one, instead of one job per asset. Each push starts fewer billed builds, and a change to an asset no longer changes the pipeline's own stack. Assets of a type are published one after another, so an app with many large or Docker assets can take longer to publish. If one fails, retrying the stage reruns the whole job, which skips the assets that are already published. An existing pipeline replaces its per-asset CodeBuild projects, with their build history view, on its next self-update.
