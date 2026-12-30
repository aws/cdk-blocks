---
"@aws-cdk-blocks/hosting": patch
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/create-blocks-app": patch
---

An unsupported SvelteKit version is now refused before any build runs. `Hosting` checks the installed `@sveltejs/kit` before it runs `buildCommand`, and `UnsupportedSvelteKitVersionError` names the versions to install. `create-blocks-app .` stops before it writes anything in a project on a SvelteKit major that is newer than the supported ones. The Hosting README now states the supported range. The new `assertFrameworkSupported(framework, projectDir)` from `@aws-cdk-blocks/hosting/adapters` runs these build-free checks.
