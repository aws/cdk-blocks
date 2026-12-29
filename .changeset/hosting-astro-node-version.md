---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A server-rendered Astro 4, 6 or 7 app without an `adapter` can now build: `Hosting` installs an `@astrojs/node` release that fits the installed Astro version, instead of version 9, which accepts only Astro 5. An older Astro can get an older `@astrojs/node`, and some older versions still fail to build or to serve, so use the newest release of your Astro major.

An `@astrojs/node` that is already installed is kept. If it is made for another Astro major, for example because an earlier deploy saved version 9 to the `package.json` of an Astro 7 app, the build now prints a warning with the command that installs a matching release, and `AstroBuildError` repeats it.
