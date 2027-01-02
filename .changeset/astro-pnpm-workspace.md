---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Hosting uses pnpm to install `@astrojs/node` for an Astro app that shares its workspace lockfile, so the next frozen install can use the updated lockfile.
