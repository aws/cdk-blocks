// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Every string create-blocks-app uses to name AWS Amplify, the hosting
 * platform the external-hosting overlay targets: its display name, config
 * file, CLI, domain and build output, as the Amplify user guide names them
 * (docs.aws.amazon.com/amplify). Detection, the printed help and the tests
 * read them from here.
 *
 * The overlay template ships its own copy of the values it needs at synth and
 * deploy time (templates/external-hosting/cdk-blocks/platform-constants.mjs)
 * because it runs inside the developer's app; `hosting-platform.test.ts` fails
 * if the two drift.
 */
export const PLATFORM_NAME = 'Amplify';

/** The platform config file, as the Amplify user guide names it (a list, so detection reads one source). */
export const PLATFORM_CONFIG_FILES = ['amplify.jsonc'] as const;

/** The platform CLI, a subcommand of AWS CLI v2, for printed commands. */
export const PLATFORM_CLI_COMMAND = 'aws amplifygen3';

/**
 * Regions the platform runs in. The app, and so its backend stack, lives in
 * the Region the AWS CLI is configured for (recorded in cdk.json); another one
 * only gets a warning.
 */
export const PLATFORM_REGIONS = ['us-east-1', 'us-east-2', 'us-west-2', 'ap-south-1', 'ap-southeast-2', 'ap-northeast-1', 'eu-west-1', 'eu-west-2', 'eu-north-1'] as const;

/** Next.js build step the platform writes into a new config (`npx <package>`). */
export const PLATFORM_NEXT_ADAPTER_PACKAGE = '@aws-amplifygen3/adapter-nextjs';

/** The platform's production environment (the one `<stackId>-prod` belongs to). */
export const PLATFORM_PRODUCTION_ENV = 'production';

/** The platform's default preview environment. */
export const PLATFORM_PREVIEW_ENV = 'preview';

/** Build output the platform's Next.js build step writes; never committed. */
export const PLATFORM_BUILD_OUTPUT_DIR = '.amplify';

/** `--host` value that creates a new Next.js app hosted on the platform. */
export const PLATFORM_HOST = 'amplify';

/** The overlay template applied to an existing platform app (not a platform name). */
export const OVERLAY_TEMPLATE = 'external-hosting';

/**
 * Top-level key of the platform config that declares the platform's own
 * backend (a database, sign-in and a data API).
 */
export const PLATFORM_BACKEND_KEY = 'backend';

/**
 * The platform config a new app starts with: exactly what the platform CLI's
 * `create` writes for a Next.js app (key order, 2-space indent, trailing
 * newline). Nothing from Blocks goes in it: the stack's AmplifyHosting sets
 * BLOCKS_API_URL on the environment, and Amplify builds the site with this
 * config.
 */
export function platformAppConfig(appName: string): string {
  return JSON.stringify({
    name: appName,
    env: { [PLATFORM_PRODUCTION_ENV]: {}, [PLATFORM_PREVIEW_ENV]: {} },
    deploy: {
      install: 'npm ci',
      build: `npx ${PLATFORM_NEXT_ADAPTER_PACKAGE}`,
      output_directory: PLATFORM_BUILD_OUTPUT_DIR,
    },
  }, null, 2) + '\n';
}

/**
 * The scaffolded stack with `existingApp: true` on its AmplifyHosting, for an
 * app that exists already (`create-blocks-app .` next to its amplify.jsonc).
 * The stack then uses that app instead of creating one with the same name.
 */
export function withExistingApp(indexCdk: string): string {
  const anchor = '    environment: amplifyEnv,\n';
  if (!indexCdk.includes(anchor)) throw new Error('cdk-blocks/index.cdk.ts has no AmplifyHosting environment line to add existingApp after.');
  return indexCdk.replace(
    anchor,
    `${anchor}    // The ${PLATFORM_NAME} app exists already: the stack sets this environment's\n` +
      `    // variables and deploys its site, and leaves the rest of the app as it is.\n` +
      '    existingApp: true,\n',
  );
}

/** The one deploy command, and what it does, after scaffolding. */
export function printPlatformDeploy(appName: string | undefined, region: string, opts: { script?: string; existingApp?: boolean } = {}): void {
  const app = appName ? `"${appName}"` : `named in your config's "name" (add it first)`;
  console.log('');
  console.log(`Deploy (needs AWS credentials; the app is in ${region}):`);
  console.log(`  npm run ${opts.script ?? 'deploy'}   # the backend, then the site on ${PLATFORM_NAME}`);
  console.log('');
  console.log(opts.existingApp
    ? `  It deploys the site to your ${PLATFORM_NAME} app ${app}, replacing what is live, and stops if the app isn't in ${region}.`
    : `  The first deploy creates the ${PLATFORM_NAME} app ${app}.`);
  console.log(opts.existingApp
    ? `  The stack doesn't change the app's Git settings: if pushes deploy, each one stops the next npm run ${opts.script ?? 'deploy'}.\n` +
      `  Turn that off with: aws amplifygen3 env edit --env ${PLATFORM_PRODUCTION_ENV} --deploy-on-push disable --deploy-on-pull-request disable`
    : `  Git pushes don't deploy: npm run ${opts.script ?? 'deploy'} deploys the site.`);
  console.log(`  Preview: BLOCKS_AMPLIFY_ENV=${PLATFORM_PREVIEW_ENV} npm run ${opts.script ?? 'deploy'}`);
  console.log('');
}
