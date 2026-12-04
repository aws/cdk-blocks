import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveAwsRegion } from './aws-region.mjs';

/**
 * The region this app's stack lives in, from `.cdk-blocks/config.json` ("region").
 *
 * Every deploy path (the hosting build and `npm run deploy` on a laptop)
 * synthesizes the stack into this region, whatever the AWS profile says, so
 * they all update the same stack. An explicit AWS_REGION / AWS_DEFAULT_REGION
 * that disagrees is an error: deploying it would create a second, empty stack
 * in the other region.
 *
 * Returns undefined when no region is recorded, which leaves the stack
 * environment-agnostic (the region then comes from your AWS profile).
 */
export function readStackRegion(projectRoot: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const config = JSON.parse(readFileSync(join(projectRoot, '.cdk-blocks', 'config.json'), 'utf-8'));
  const region = typeof config.region === 'string' && config.region ? config.region : undefined;
  if (!region) return undefined;
  // `npm run destroy`, `secret` and the other CDK Blocks tasks read `region`
  // from cdk.json, so the two files must agree or they reach different stacks.
  const cdkJsonPath = join(projectRoot, 'cdk.json');
  const cdkRegion = existsSync(cdkJsonPath) ? JSON.parse(readFileSync(cdkJsonPath, 'utf-8')).region : undefined;
  if (cdkRegion !== region) {
    throw new Error(
      `cdk.json has ${cdkRegion === undefined ? 'no "region"' : `"region": ${JSON.stringify(cdkRegion)}`}, but this app's stack lives in ${region} (.cdk-blocks/config.json "region"). ` +
      `Set "region": "${region}" in cdk.json, so every CDK Blocks task reaches the same stack.`,
    );
  }
  for (const name of ['AWS_REGION', 'AWS_DEFAULT_REGION']) {
    const value = env[name];
    if (value && value !== region) {
      throw new Error(
        `${name} is ${value}, but this app's stack lives in ${region} (.cdk-blocks/config.json "region"). ` +
        `Unset ${name} or set it to ${region}. To really move the stack to another region, change "region" in both .cdk-blocks/config.json and cdk.json.`,
      );
    }
  }
  return region;
}

/**
 * The Region `npm run deploy` works in, and pins this process (and what it
 * starts) to it: the AWS CLI's Region (AWS_REGION, AWS_DEFAULT_REGION, then
 * the profile), which is where the platform app lives. It must match the
 * Region recorded with the app, when one is recorded, so every machine reaches
 * the same stack. Throws with what to do when it is unset or differs.
 */
export function pinStackRegion(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  resolve: typeof resolveAwsRegion = resolveAwsRegion,
): string {
  const recorded = readStackRegion(projectRoot, env);
  const resolved = resolve({ env });
  if (!resolved) {
    throw new Error(
      `No AWS Region is set for the AWS CLI${recorded ? `, and this app's stack lives in ${recorded}` : ''}. ` +
      `Set one with \`aws configure set region ${recorded ?? '<region>'}\` or AWS_REGION=${recorded ?? '<region>'}.`,
    );
  }
  if (recorded && resolved.region !== recorded) {
    throw new Error(
      `The AWS CLI's Region is ${resolved.region} (from ${resolved.source}), but this app's stack lives in ${recorded} (.cdk-blocks/config.json and cdk.json "region"). ` +
      `Use ${recorded} (for example AWS_REGION=${recorded}). To really move the app to another Region, change "region" in both files.`,
    );
  }
  env.AWS_REGION = env.AWS_DEFAULT_REGION = resolved.region;
  return resolved.region;
}
