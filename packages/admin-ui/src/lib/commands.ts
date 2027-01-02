// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The commands the dashboard tells a user to run, in one place so that every page
 * gives the same ones. They are the `deploy` and `sandbox` npm scripts of the
 * project templates. The `amplify` template defines neither.
 */

/**
 * How to deploy the given stage, as a command a user can paste.
 *
 * The two stages map to two different scripts, which is the whole reason this
 * cannot be one constant: `sandbox` is the per-developer stack and `production`
 * is the shared one.
 */
export function deployCommandFor(stage: string): string {
	return stage === 'production' ? 'npm run deploy' : 'npm run sandbox';
}
