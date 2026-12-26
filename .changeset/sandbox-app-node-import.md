---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

`npm run sandbox`, `npm run sandbox:deploy`, `npm run sandbox:preview` and `npm run sandbox:destroy` start the CDK app with `node --import <tsx>` instead of `npm exec tsx`, so each synth, including each reload while the sandbox watches, no longer starts npm and the `tsx` CLI first. The synthesized templates are unchanged. An app without its own `tsx` now uses the one that `aws-cdk-blocks` depends on. A script that calls `startSandbox()` or `destroySandbox()` directly loads the app's own `tsx`, so the app must have it installed: npm no longer offers to download it.
