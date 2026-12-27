// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The commands the dashboard tells a user to run, in one place so the pages cannot contradict each other.
// `deploy` and `sandbox` are npm scripts of the project templates; the `amplify` template defines neither.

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

/**
 * How the dashboard is started, phrased as an example rather than a fact.
 *
 * `npm run dashboard` exists only in the `default` template, so asserting it
 * would be wrong in most projects. What is always true is the requirement it
 * serves: the dashboard has to be launched by its own CLI, because that is what
 * mints the per-process session token the browser needs.
 */
export const START_DASHBOARD_HINT = 'start it from your project (e.g. npm run dashboard)';
