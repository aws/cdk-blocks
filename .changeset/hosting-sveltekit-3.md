---
"@aws-cdk-blocks/hosting": minor
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/create-blocks-app": minor
"aws-cdk-blocks": minor
---

`Hosting` deploys SvelteKit 3 apps (`@sveltejs/kit` 3 with `@sveltejs/adapter-node` 6), next to SvelteKit 2. It reads `appDir`, `paths.base` and the adapter from the `sveltekit({ … })` call in your Vite config, also when the config is a function. An app from `npx sv create` works as it is: when the config has no adapter or `@sveltejs/adapter-auto`, the deploy installs `@sveltejs/adapter-node` as a dev dependency and wires it for the build, without editing your config. `create-blocks-app .` accepts a SvelteKit 3 project. SvelteKit 4 and later are refused with `UnsupportedSvelteKitVersionError` until they are verified.

Native packages such as `sharp` and `@libsql/client` can't be bundled into the server: add them to `build/node_modules/` in your build script (see the Hosting README). Synth warns about some of them in a SvelteKit 3 app (`@aws-cdk-blocks/hosting:SvelteKitNativePackage`); others, such as older `sharp` versions, `better-sqlite3` and Prisma's engines, are not noticed.

SvelteKit 2 apps: `/_app/env.js`, which a prerendered page loads when it reads `$env/dynamic/public`, and `/_app/env.script.js`, which a service worker loads when it reads a runtime variable from `$app/env/public`, now go to the server instead of the static files. With `paths.base`, the static files are published where the front door looks them up.
