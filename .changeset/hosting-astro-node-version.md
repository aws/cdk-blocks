---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A server-rendered Astro 4, 6 or 7 app without an `adapter` now deploys. `Hosting` installed `@astrojs/node` 9 for every app, which accepts only Astro 5, so with npm the install failed with `AstroBridgeInstallError`, and with pnpm the build failed. It now installs the newest `@astrojs/node` release that accepts the installed Astro version, including a pinned older one such as 7.4.14, which the newest `@astrojs/node` 11 rejects. It reads the accepted versions with `npm view`, and uses the `@astrojs/node` major that matches the Astro major when that lookup fails.

An `@astrojs/node` that is already installed is kept. If it doesn't accept the installed Astro version, for example because an earlier deploy saved version 9 to the `package.json` of an Astro 7 app, the build now prints a warning with the command that installs a matching release, and `AstroBuildError` repeats it.
