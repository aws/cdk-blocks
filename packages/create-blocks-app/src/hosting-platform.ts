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

/**
 * A config file name the Amplify user guide doesn't document. An app that has
 * it instead of PLATFORM_CONFIG_FILES is refused rather than given the
 * standard (CDK Blocks Hosting) integration.
 */
export const PLATFORM_UNSUPPORTED_CONFIG_FILE = 'amplify.json';

/**
 * The platform CLI: a subcommand of AWS CLI v2 (`aws <PLATFORM_CLI>`), and the
 * name of a binary named `amplifygen3` on PATH that step 1 falls back to when
 * that is missing (never named in printed messages).
 */
export const PLATFORM_CLI = 'amplifygen3';

/** The documented form of the platform CLI, for printed commands and the install hint. */
export const PLATFORM_CLI_COMMAND = 'aws amplifygen3';

/**
 * Regions the platform runs in. The app, and so its backend stack, lives in
 * the Region the AWS CLI is configured for; another one only gets a warning.
 */
export const PLATFORM_REGIONS = ['us-east-1', 'us-east-2', 'us-west-2', 'ap-south-1', 'ap-southeast-2', 'ap-northeast-1', 'eu-west-1', 'eu-west-2', 'eu-north-1'] as const;

/** Next.js build step the platform writes into a new config (`npx <package>`). */
export const PLATFORM_NEXT_ADAPTER_PACKAGE = '@aws-amplifygen3/adapter-nextjs';

/** Apex of the hosted site domains: `https://[<label>--]<app host>.<domain>`. */
export const PLATFORM_APP_DOMAIN = 'amplify.app';

/** ARN service names of a platform environment alias. */
export const PLATFORM_ARN_SERVICES = ['amplifygen3'] as const;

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
 * newline). Nothing from Blocks goes in it: `npm run deploy` deploys the
 * backend and sets BLOCKS_API_URL on the environment, and the platform builds
 * the site.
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

/** Variable `npm run deploy` sets on the platform environment. */
export const BLOCKS_API_URL_VAR = 'BLOCKS_API_URL';

/** `npm run deploy -- --platform-env <env>` picks a non-production environment. */
export const PLATFORM_ENV_FLAG = '--platform-env';

/** A printed platform CLI command, in the documented form, for the app's Region. */
export function platformCommand(args: string, region: string | undefined): string {
  return `${PLATFORM_CLI_COMMAND} ${args} --region ${region ?? '<region>'}`;
}
