---
'@aws-cdk-blocks/hosting': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/create-blocks-app': patch
'aws-cdk-blocks': patch
---

`Hosting` and `create-blocks-app` now detect an app that depends on `nitro` (Nitro 3, which current TanStack Start apps use) as `framework: 'nitro'`. Before, it was taken for a single-page app, and synth failed because `dist/` or `index.html` was missing. An app that also declares `next`, `astro` or `@sveltejs/kit` keeps that framework. An app that deploys a static site stays `spa`: one that sets `buildOutputDir` or `customAdapter`, or that has a `dist/index.html` after `buildCommand` has run. In that last case a new synth warning, `@aws-cdk-blocks/core:NitroAppDeployedAsStaticSite`, says that `dist/` is deployed as a static site and that `framework: 'nitro'` deploys the server; `cdk synth --strict` fails on it until the app sets `framework`. When the Nitro adapter builds the app and that build writes both `.output` and `dist/index.html`, synth fails with `AmbiguousBuildOutputError` and asks for `framework`. When a Nitro or TanStack Start app has no static build where `Hosting` looks for one, the error now says how to deploy its server: add the Nitro plugin if it is missing, set `framework: 'nitro'`, and remove `buildCommand` and `buildOutputDir`. When a Nitro build has no server, the error says how to deploy a static site.

The Nitro adapter no longer adds its S3 cache plugin to an app that uses Nitro 3 without Nuxt. The plugin imports `#imports`, which Nitro 3 doesn't have, so an app with `serverDir: './server'` failed to build or its server failed to start. In such an app each server instance keeps what `swr` and `cache` route rules cache in its own memory, unless the app sets Nitro's `cache.driver: 'kv'` with a shared storage, and the build prints a warning naming those routes. Nuxt and Nitro 2 (`nitropack`) apps keep the S3 cache.
