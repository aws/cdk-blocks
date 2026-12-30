---
"@aws-cdk-blocks/hosting": minor
---

`npm run deploy` and `npm run sandbox` now show the warning that OpenNext doesn't support the app's Next.js version. It was printed as build output, which they hide by default. It is now also a synth warning, `@aws-cdk-blocks/hosting:NextVersionUnsupported`, and a failed OpenNext build names it as the likely cause.

The check also covers Next.js 16.5, which OpenNext accepts in its peer range but can't build before 4.2.2: the warning names the versions to move to.

A deploy manifest can carry `warnings` (`{ id, message }`), which `HostingConstruct` adds as synth warnings.
