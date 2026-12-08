import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORM_NAME } from './platform-constants.mjs';

/**
 * The Region this app's stack and its Amplify app live in: `region` in
 * cdk.json, which create-blocks-app records. The CDK Blocks deploy, destroy
 * and secret tasks read it there first too, so every machine reaches the same
 * stack and the same app whatever its AWS profile says. Without it, the CDK
 * CLI's Region (CDK_DEFAULT_REGION, from the profile) is used.
 *
 * AmplifyHosting needs a concrete Region (it names the preview role with it),
 * so none at all is an error.
 */
export function readStackRegion(projectRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const cdkJsonPath = join(projectRoot, 'cdk.json');
  const recorded = existsSync(cdkJsonPath) ? JSON.parse(readFileSync(cdkJsonPath, 'utf-8')).region : undefined;
  if (typeof recorded === 'string' && recorded) return recorded;
  const region = env.CDK_DEFAULT_REGION;
  if (region) return region;
  throw new Error(
    `No AWS Region: cdk.json has no "region" and the AWS CLI has none. Add "region" to cdk.json (the Region of the ${PLATFORM_NAME} app), ` +
    'or set one with `aws configure set region <region>`.',
  );
}
