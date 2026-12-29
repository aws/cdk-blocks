---
'@aws-cdk-blocks/hosting': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/create-blocks-app': patch
'aws-cdk-blocks': patch
---

`Hosting` and `create-blocks-app` now detect an app that depends on `nitro` (Nitro 3, which current TanStack Start apps use) as `framework: 'nitro'`. Before, it was taken for a single-page app, and synth failed because `dist/` or `index.html` was missing. A TanStack Start app without `nitro` is still treated as `spa`, which fits its SPA mode; when it has no static build, the error now says to add the Nitro plugin and set `framework: 'nitro'`. An app that declares `nitro` but deploys a static site needs `framework: 'spa'` or `'static'` now.

The Nitro adapter no longer adds its S3 cache plugin to an app that uses Nitro 3 without Nuxt. The plugin imports `#imports`, which Nitro 3 doesn't have, so an app with `serverDir: './server'` failed to build or its server failed to start. In such an app each server instance keeps what `swr` and `cache` route rules cache in its own memory, and the build prints a warning naming those routes. Nuxt and Nitro 2 (`nitropack`) apps keep the S3 cache.
