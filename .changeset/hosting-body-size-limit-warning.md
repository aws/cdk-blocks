---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Synth now warns (`@aws-cdk-blocks/hosting:BodySizeLimitAboveLambda`) when an Astro or SvelteKit app on Lambda sets the adapter's `bodySizeLimit` above what its front door can pass to the function: about 4.4 MiB for a binary body, or 1 MB behind an ALB. AWS answers a larger body with a 413 before the app sees it, whatever `bodySizeLimit` says. Apps that don't set the option get no warning, and the deployed resources are unchanged. The README now lists the limit per compute type and front door, and how to take larger uploads: a presigned upload to S3 with `FileBucket`, or `compute.type: 'web-function'`.
