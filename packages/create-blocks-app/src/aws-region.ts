// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The AWS Region a new Amplify app and its backend go in, resolved the way
 * the AWS CLI resolves it: AWS_REGION, then AWS_DEFAULT_REGION, then the
 * selected profile's region (`aws configure get region`, which follows
 * AWS_PROFILE). create-blocks-app records it in cdk.json, so every deploy,
 * from any machine, reaches the same stack and the same app.
 */
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

/** An AWS Region code, such as us-east-2. */
export const REGION_CODE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/**
 * The selected profile's region from the AWS CLI's config, or undefined (no
 * AWS CLI, or no region: exit 1). Any other failure, such as a profile that
 * doesn't exist, throws with the AWS CLI's message.
 */
export function profileRegion(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  // A fixed command line, so a shell is safe; Windows needs one for aws.cmd shims.
  // Run from the temp directory: Windows looks for `aws` in the current
  // directory first, and that may be a cloned project.
  const cwd = tmpdir();
  const r = platform === 'win32'
    ? spawnSync('aws configure get region', { shell: true, cwd, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, windowsHide: true })
    : spawnSync('aws', ['configure', 'get', 'region'], { cwd, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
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
export function resolveAwsRegion({ env = process.env, fromProfile = profileRegion }: { env?: NodeJS.ProcessEnv; fromProfile?: (env: NodeJS.ProcessEnv) => string | undefined } = {}): { region: string; source: string } | undefined {
  for (const name of ['AWS_REGION', 'AWS_DEFAULT_REGION']) {
    const value = env[name];
    if (value) return checked(value, name);
  }
  const region = fromProfile(env);
  return region ? checked(region, env.AWS_PROFILE ? `AWS CLI profile ${env.AWS_PROFILE}` : 'the AWS CLI profile') : undefined;
}

function checked(region: string, source: string): { region: string; source: string } {
  if (!REGION_CODE.test(region)) throw new Error(`${source} is ${JSON.stringify(region)}, which is not an AWS Region code such as us-east-2.`);
  return { region, source };
}
