---
"@aws-cdk-blocks/hosting": minor
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/create-blocks-app": minor
"aws-cdk-blocks": minor
---

`Hosting` deploys SvelteKit 3 apps (`@sveltejs/kit` 3 with `@sveltejs/adapter-node` 6), next to SvelteKit 2. It reads `appDir`, `paths.base` and the adapter from the `sveltekit({ … })` call in your Vite config, also when the config is a function. An app from `npx sv create` works as it is: when the config has no adapter or `@sveltejs/adapter-auto`, the deploy installs `@sveltejs/adapter-node` as a dev dependency and wires it for the build, without editing your config. `create-blocks-app .` accepts a SvelteKit 3 project. SvelteKit 4 and later are refused with `UnsupportedSvelteKitVersionError` until they are verified.
