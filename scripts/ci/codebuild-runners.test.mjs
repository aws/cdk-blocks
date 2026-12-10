// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Checks the jobs that can run on the CodeBuild-hosted runners
// (test-infra/codebuild-runner-stack.ts). Each picks them only when the
// CODEBUILD_JOBS repository variable lists it, never for a fork PR (a fork's
// code must not reach a runner in our account), and otherwise falls back to
// the GitHub-hosted runner it had. None of them may mint AWS credentials:
// moving an E2E job is a decision of its own.
//
// Run: node --test scripts/ci/codebuild-runners.test.mjs

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = new URL('../../', import.meta.url);
const WORKFLOWS = fileURLToPath(new URL('.github/workflows/', ROOT));
const stackSource = readFileSync(new URL('test-infra/codebuild-runner-stack.ts', ROOT), 'utf8');
const PROJECT = /export const RUNNER_PROJECT_NAME = '([\w-]+)';/.exec(stackSource)?.[1];

const FORK_GUARD =
	"(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)";

const codebuildJobs = readdirSync(WORKFLOWS)
	.filter((f) => /\.ya?ml$/.test(f))
	.flatMap((file) =>
		Object.entries(parse(readFileSync(`${WORKFLOWS}${file}`, 'utf8'))?.jobs ?? {})
			.filter(([, job]) => JSON.stringify(job['runs-on'] ?? '').includes('codebuild'))
			.map(([id, job]) => ({ file, id, job, runsOn: String(job['runs-on']).replace(/\s+/g, ' ').trim() })),
	);

describe('CodeBuild runner jobs', () => {
	it('finds the project name in test-infra and at least one job', () => {
		assert.ok(PROJECT, 'no RUNNER_PROJECT_NAME in test-infra/codebuild-runner-stack.ts');
		assert.ok(codebuildJobs.length > 0);
	});

	for (const { file, id, job, runsOn } of codebuildJobs) {
		describe(`${file} ${id}`, () => {
			it('uses the CodeBuild runner only when CODEBUILD_JOBS lists this job', () => {
				assert.ok(
					runsOn.startsWith(`\${{ (contains(fromJSON(vars.CODEBUILD_JOBS || '[]'), '${id}') && ${FORK_GUARD}) && `),
					runsOn,
				);
			});

			it("asks for this repo's runner project with a per-run label", () => {
				assert.ok(
					runsOn.includes(
						`fromJSON(format('["codebuild-${PROJECT}-{0}-{1}","instance-size:large"]', github.run_id, github.run_attempt))`,
					),
					runsOn,
				);
			});

			it('falls back to the GitHub-hosted runner', () => {
				assert.ok(runsOn.endsWith("|| 'ubuntu-latest' }}"), runsOn);
			});

			it('mints no AWS credentials and uses no deployment environment', () => {
				assert.equal(job.environment, undefined);
				assert.notEqual(job.permissions?.['id-token'], 'write');
			});
		});
	}
});
