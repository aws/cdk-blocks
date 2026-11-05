// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The deploy both ways onto the platform end with: two commands, CDK Blocks first.
 * `npm run deploy` (templates/external-hosting/cdk-blocks/scripts/deploy.ts) deploys the
 * backend stack and sets BLOCKS_API_URL on the platform environment; the
 * platform's own deploy then builds and hosts the site with its config as is.
 */
import { BLOCKS_API_URL_VAR, PLATFORM_CLI_COMMAND, PLATFORM_ENV_FLAG, PLATFORM_NAME, PLATFORM_PREVIEW_ENV, PLATFORM_PRODUCTION_ENV, platformCommand } from './hosting-platform.js';

/** Step 1, for a project whose `deploy` script is `script`. */
export const stepOne = (script = 'deploy') => `npm run ${script}`;
export const STEP_ONE = stepOne();
/** Step 2, for an app in `region`. */
export const stepTwo = (region: string) => platformCommand(`deploy --env ${PLATFORM_PRODUCTION_ENV}`, region);

/** The two deploy lines, padded so their comments line up. */
export function twoStepLines(region: string, script = 'deploy'): string[] {
  const one = stepOne(script);
  const two = stepTwo(region);
  const width = Math.max(one.length, two.length) + 2;
  return [
    `  ${one.padEnd(width)}# 1. CDK Blocks deploys the backend stack and sets ${BLOCKS_API_URL_VAR} on ${PLATFORM_NAME}`,
    `  ${two.padEnd(width)}# 2. ${PLATFORM_NAME} builds and hosts the site`,
  ];
}

export function printTwoStepDeploy(appName: string | undefined, region: string, script = 'deploy', createsApp = true): void {
  const one = stepOne(script);
  console.log('');
  console.log(`Deploy in two steps (needs AWS CLI v2, which includes \`${PLATFORM_CLI_COMMAND}\`, and AWS credentials; the app is in ${region}):`);
  for (const line of twoStepLines(region, script)) console.log(line);
  console.log('');
  const app = appName ? `"${appName}"` : `named in your config's "name" (add it first)`;
  console.log(createsApp
    ? `  Step 1 creates the ${PLATFORM_NAME} app ${app} in ${region} if it doesn't exist yet. Rerun it when the backend`
    : `  Step 1 uses your ${PLATFORM_NAME} app ${app} in ${region}, and stops if it isn't there. Rerun it when the backend`);
  console.log('  changes; a site-only change needs only step 2.');
  console.log(`  The first time, run step 1 once more after step 2: ${PLATFORM_NAME} gives the site its URL on its`);
  console.log('  first deploy, and the backend only accepts browser calls from the URLs it knows.');
  console.log(`  Another environment: ${one} -- ${PLATFORM_ENV_FLAG} ${PLATFORM_PREVIEW_ENV}, then ${platformCommand(`deploy --env ${PLATFORM_PREVIEW_ENV}`, region)}`);
  console.log(`  If \`${PLATFORM_CLI_COMMAND}\` is not found, install or update to the latest AWS CLI v2 and check it with \`${PLATFORM_CLI_COMMAND} help\`.`);
  console.log('');
}
