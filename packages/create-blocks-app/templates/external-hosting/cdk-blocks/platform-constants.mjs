// AWS Amplify's names, for the backend and `npm run deploy`, as the Amplify user
// guide names them. The code in cdk-blocks/ reads them from here.
// create-blocks-app keeps the same values in src/hosting-platform.ts, and its
// tests fail if the two drift.

/** Display name of the hosting platform. */
export const PLATFORM_NAME = 'Amplify';
/** The platform config file. */
export const CONFIG_FILES = ['amplify.jsonc'];
/** The platform CLI: a subcommand of AWS CLI v2 (and a binary named `amplifygen3` on PATH that step 1 falls back to). */
export const PLATFORM_CLI = 'amplifygen3';
/** The documented form of the platform CLI, for printed commands and the install hint. */
export const PLATFORM_CLI_COMMAND = 'aws amplifygen3';
/** Regions the platform runs in; the app's Region is the AWS CLI's. */
export const PLATFORM_REGIONS = ['us-east-1', 'us-east-2', 'us-west-2', 'ap-south-1', 'ap-southeast-2', 'ap-northeast-1', 'eu-west-1', 'eu-west-2', 'eu-north-1'];
/** Apex of the hosted site domains: `https://[<label>--]<app host>.<APP_DOMAIN>`. */
export const APP_DOMAIN = 'amplify.app';
/** ARN service names of a platform environment alias. */
export const ARN_SERVICES = ['amplifygen3'];
