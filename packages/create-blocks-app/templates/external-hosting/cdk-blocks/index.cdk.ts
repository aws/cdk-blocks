import * as cdk from 'aws-cdk-lib';

import { BlocksStack, BlocksPresets } from 'aws-cdk-blocks/cdk';
import { AmplifyHosting } from 'aws-cdk-blocks/cdk/amplify';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getAmplifyEnvironment, getStackName } from 'aws-cdk-blocks/scripts';
import { readStackRegion } from './stack-region.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = new cdk.App();

const sandboxMode = app.node.tryGetContext('sandboxMode') === 'true';
const projectRoot = app.node.tryGetContext('projectRoot') || process.cwd();

// The Amplify environment `npm run deploy` deploys to. Each environment has its
// own stack: `BLOCKS_AMPLIFY_ENV=preview npm run deploy` deploys the preview
// site with its own backend (<stackId>-env-preview), after the production stack.
const amplifyEnv = getAmplifyEnvironment() ?? 'production';

export const blocksStack = await BlocksStack.create(app, getStackName({ sandbox: sandboxMode, projectRoot }), {
  // The app's Region, recorded in cdk.json (see ./stack-region.ts).
  env: { region: readStackRegion(projectRoot) },
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production,
});

// Amplify builds and hosts the site. The stack declares the Amplify app and
// sets BLOCKS_API_URL on its environment; `npm run deploy` then uploads the
// site and waits for Amplify's build, against the backend that is already
// live. The site's URL is cached in cdk.context.json, and the API trusts it.
// A sandbox is backend-only.
if (!sandboxMode) {
  new AmplifyHosting(blocksStack, 'Hosting', {
    root: join(__dirname, '..'),
    api: blocksStack,
    environment: amplifyEnv,
  });
}
