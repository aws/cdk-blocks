// The AWS Region the platform CLI uses, resolved the way the AWS CLI resolves
// it: AWS_REGION, then AWS_DEFAULT_REGION, then the selected profile's region
// (`aws configure get region`, which follows AWS_PROFILE). Plain Node, so both
// create-blocks-app and `npm run deploy` load it.
import { spawnSync } from 'node:child_process';

/** An AWS Region code, such as us-east-2. */
export const REGION_CODE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/**
 * The selected profile's region from the AWS CLI's config, or undefined (no
 * AWS CLI, or no region: exit 1). Any other failure, such as a profile that
 * doesn't exist, throws with the AWS CLI's message.
 */
export function profileRegion(env = process.env, platform = process.platform) {
  // A fixed command line, so a shell is safe; Windows needs one for aws.cmd shims.
  const r = platform === 'win32'
    ? spawnSync('aws configure get region', { shell: true, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, windowsHide: true })
    : spawnSync('aws', ['configure', 'get', 'region'], { env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
  if (r.status !== 0 && r.status !== 1 && !r.error) {
    const why = (r.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? `exit ${r.status}`;
    throw new Error(`\`aws configure get region\` failed: ${why}`);
  }
  const value = r.status === 0 ? (r.stdout ?? '').trim() : '';
  return value || undefined;
}

/**
 * `{ region, source }`, or undefined when none is set. `source` says where the
 * region came from, for messages. A value that is not a Region code throws.
 */
export function resolveAwsRegion({ env = process.env, fromProfile = profileRegion } = {}) {
  for (const name of ['AWS_REGION', 'AWS_DEFAULT_REGION']) {
    if (env[name]) return checked(env[name], name);
  }
  const region = fromProfile(env);
  return region ? checked(region, env.AWS_PROFILE ? `AWS CLI profile ${env.AWS_PROFILE}` : 'the AWS CLI profile') : undefined;
}

function checked(region, source) {
  if (!REGION_CODE.test(region)) throw new Error(`${source} is ${JSON.stringify(region)}, which is not an AWS Region code such as us-east-2.`);
  return { region, source };
}
