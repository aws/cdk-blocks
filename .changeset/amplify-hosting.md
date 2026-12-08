---
"@aws-cdk-blocks/core": minor
"@aws-cdk-blocks/hosting": minor
"@aws-cdk-blocks/create-blocks-app": minor
---

feat: host the site on AWS Amplify, deployed by the CDK Blocks stack

`AmplifyHosting` (`@aws-cdk-blocks/core/cdk`) goes where `Hosting` would in `index.cdk.ts`. One `cdk deploy` creates the Amplify app (`AWS::AmplifyGen3::App`) with its production and preview environments, an IAM role for each and the site's variables (`BLOCKS_API_URL` from the API's URL), then deploys the site after the backend and makes the API trust the environment's URL. Deployments made outside the stack (a rollback in Amplify, the CLI, a Git push, the console) stop the next stack deploy (`onExternalDeployment: 'fail'`, the default) or are replaced with a warning (`'deploy'`). Git pushes don't deploy unless `allowGitDeploys: true`. One stack per environment: `environment: 'preview'` sets only preview's variables, and any other name creates a custom environment. `existingApp: true` uses an app created outside the stack: it sets only that environment's variables and deploys its site. FileBuckets in the stack get a CORS rule for the environment's URL, added after the site deploy.

`AmplifySiteDeploy` (`@aws-cdk-blocks/hosting/constructs`) is the site deploy on its own: it uploads the source, has Amplify build it, and checks what is live before each deploy. `AmplifyBucketCors` adds a site's origins to buckets' CORS rules after the site deploy, keeping their own rules.

`create-blocks-app <dir> --host amplify` creates a new Next.js app on AWS Amplify with a `cdk-blocks/` backend, and `create-blocks-app .` in a Next.js app with `amplify.jsonc` adds the backend to that existing app. Either way `npm run deploy` deploys the backend and the site in one step. `withBlocks()` in `next.config` serves the API on the site's origin.
