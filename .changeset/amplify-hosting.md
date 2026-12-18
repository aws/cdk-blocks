---
"@aws-cdk-blocks/core": minor
"@aws-cdk-blocks/create-blocks-app": minor
"aws-cdk-blocks": minor
---

feat: host the site on AWS Amplify

`ManagedHosting` (exported from `@aws-cdk-blocks/core/cdk` and `aws-cdk-blocks/cdk`; an app that constructs it needs `aws-cdk-lib` 2.279.0 or later) goes where `Hosting` would in `index.cdk.ts`. The stack declares the Amplify app with its production and preview environments (`CfnApp`), or a custom environment (`CfnEnvironment`), an IAM role for each and the site's variables (`BLOCKS_API_URL`). After `cdk deploy`, `npm run deploy` uploads the site, prints Amplify's build and the URL, and records the URL and the custom domains routed to it in `cdk.context.json`, so the API and FileBuckets trust them (`origins` adds more). A failed build leaves the backend deployed and the previous site live. Deployments made outside the stack stop the site deploy (`onExternalDeployment: 'fail'`, the default) or are replaced with a warning (`'deploy'`). `existingApp: true` uses an app created outside the stack. `BLOCKS_AMPLIFY_ENV` selects another Amplify environment's stack (`<stackId>-env-<name>`) for deploy and destroy. The stack keeps the Amplify app (or custom environment), its roles and their policies when it lets go of them, since an app can hold other stacks' environments: `npm run destroy`, removing `ManagedHosting` or a new `appName` leave the app serving, and the destroy prints the `aws amplifygen3 app delete` (or `env delete`) command. `removalPolicy: RemovalPolicy.DESTROY` deletes them with the stack instead, for an app with a single environment. `Hosting` now adds its origins to `CORS_HOSTING_ORIGINS` instead of replacing the list, so two sites on one backend both keep theirs.

`create-blocks-app <dir> --host amplify` creates a new Next.js app on AWS Amplify with a `cdk-blocks/` backend, and `create-blocks-app .` in a Next.js app with `amplify.jsonc` adds the backend to that existing app. Either way `npm run deploy` deploys the backend and the site. `withBlocks()` in `next.config` serves the API on the site's origin.

`cdk-blocks deploy --site-only` deploys only the site, for a pipeline that runs `cdk deploy` itself.
