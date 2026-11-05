---
"@aws-cdk-blocks/create-blocks-app": minor
---

Add a CDK Blocks backend to a Next.js app on AWS Amplify. `create-blocks-app <dir> --host amplify` creates a new app, and `create-blocks-app .` in an existing Next.js app with `amplify.jsonc` adds the `cdk-blocks/` backend. Deploying takes two steps: `npm run deploy` deploys the backend and sets its URL on the Amplify environment, then `aws amplifygen3 deploy` builds and hosts the site.
