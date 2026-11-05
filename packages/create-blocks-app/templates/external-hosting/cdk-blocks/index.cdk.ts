import * as cdk from 'aws-cdk-lib';

import { BlocksStack, BlocksPresets, registerConfig } from 'aws-cdk-blocks/cdk';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getStackId, getStackName } from 'aws-cdk-blocks/scripts';
import { readStackRegion } from './stack-region.js';
import { DEFAULT_ENVS, applyPlatformBucketCors, pinPublicOriginOnFunctions, platformAllowedOrigins, platformPublicOrigin } from './platform.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = new cdk.App();

const sandboxMode = app.node.tryGetContext('sandboxMode') === 'true';
const projectRoot = app.node.tryGetContext('projectRoot') || process.cwd();

// `npm run deploy -- --platform-env <env>` deploys a non-production platform env
// to its own stack, <stackId>-platform-<env> (see ./scripts/platform-deploy.ts).
const platformEnv = app.node.tryGetContext('platformEnv');
const stackName = platformEnv && platformEnv !== 'production'
  ? `${getStackId(projectRoot)}-platform-${platformEnv}`
  : getStackName({ sandbox: sandboxMode, projectRoot });

// No Hosting construct here: on the platform, the platform builds and hosts the
// frontend, and this stack is the CDK Blocks API only. Browsers reach it through
// the /cdk-blocks/* rewrite that withBlocks() adds in next.config; server code
// calls BLOCKS_API_URL directly. The API checks the platform origins (see ./platform.ts).
const preset = sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production;
// The platform environment this stack serves: production, `--platform-env`, or
// any of the defaults for a developer sandbox.
const siteEnvs = platformEnv ? [platformEnv] : sandboxMode ? DEFAULT_ENVS : ['production'];
const allowedOrigins = [...preset.allowedOrigins, ...platformAllowedOrigins(projectRoot, siteEnvs)];

export const blocksStack = await BlocksStack.create(app, stackName, {
  // Region only, no account. With a concrete account and a region other than
  // us-east-1, Hosting adds a second us-east-1 stack for its CloudFront 5xx
  // alarm, which a plain `cdk deploy` can't select. Without the account,
  // Hosting skips that alarm (with a synth warning) and the app stays one stack.
  env: { region: readStackRegion(projectRoot) },
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: { ...preset, allowedOrigins },
});

// FileBuckets get the same platform origins in their S3 CORS rules, so the site
// can use presigned upload and download URLs (see ./platform.ts).
applyPlatformBucketCors(blocksStack, projectRoot, { sandbox: sandboxMode });

// Federated sign-in: Auth builds its callback on the site's public origin,
// because behind the site's rewrite the API sees only its own host. It also
// registers that callback on its Cognito client. `npm run deploy` passes the
// environment's origin in BLOCKS_PUBLIC_ORIGIN (see ./platform.ts).
const publicOrigin = platformPublicOrigin(projectRoot, { production: !sandboxMode && (!platformEnv || platformEnv === 'production') });
if (publicOrigin) {
  registerConfig(blocksStack, 'BLOCKS_PUBLIC_ORIGIN', publicOrigin);
  // Warm functions keep the config they loaded; an env change replaces them (see ./platform.ts).
  pinPublicOriginOnFunctions(blocksStack, publicOrigin);
}
