import * as cdk from 'aws-cdk-lib';

import { AmplifyHosting, BlocksStack, BlocksPresets } from 'aws-cdk-blocks/cdk';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getStackId, getStackName } from 'aws-cdk-blocks/scripts';
import { readStackRegion } from './stack-region.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = new cdk.App();

const sandboxMode = app.node.tryGetContext('sandboxMode') === 'true';
const projectRoot = app.node.tryGetContext('projectRoot') || process.cwd();

// The Amplify environment `npm run deploy` deploys to. Each environment has its
// own stack: `BLOCKS_AMPLIFY_ENV=preview npm run deploy` deploys the preview
// site with its own backend, after the production stack.
const amplifyEnv = process.env.BLOCKS_AMPLIFY_ENV || 'production';
const stackName = sandboxMode || amplifyEnv === 'production'
  ? getStackName({ sandbox: sandboxMode, projectRoot })
  : `${getStackId(projectRoot)}-${amplifyEnv}`;

export const blocksStack = await BlocksStack.create(app, stackName, {
  // The app's Region, recorded in cdk.json (see ./stack-region.ts).
  env: { region: readStackRegion(projectRoot) },
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production,
});

// Amplify builds and hosts the site, and this stack deploys it: one
// `npm run deploy` deploys the backend, sets BLOCKS_API_URL on the Amplify
// environment, then uploads the site and waits for Amplify's build. The API
// trusts the site's URL. A sandbox is backend-only.
if (!sandboxMode) {
  new AmplifyHosting(blocksStack, 'Hosting', {
    root: join(__dirname, '..'),
    api: blocksStack,
    environment: amplifyEnv,
  });
}
