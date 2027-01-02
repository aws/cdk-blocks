---
'@aws-cdk-blocks/create-blocks-app': patch
---

The Amplify Gen 2 next steps no longer say the CDK Blocks API is at the `/api` endpoint alongside the Amplify backend. They now say that after `npm run sandbox` the API URL is in `amplify_outputs.json` (`custom.blocks_api_url`), which `cdk-blocks/client.js` calls, and that `npm run blocks:dev` runs the backend locally on :3001 while the client still calls the sandbox or deployed API. The generated `cdk-blocks/client.js` says the same in its header, and its missing-URL error now says to run the Amplify sandbox or deploy the backend first.
