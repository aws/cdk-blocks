// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// The real `startSandbox` after a failed `cdk deploy`, offline: `npm` on PATH is a
// fake that writes a cloud assembly and prints recorded CDK output, and
// CloudFormation is a local server that knows the stack's status before and after.

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const STACK = 'my-app-a1b2c3-user-x1y2z3';
const DEPLOY_ROLE =
	'arn:aws:sts::123456789012:assumed-role/cdk-hnb659fds-deploy-role-123456789012-us-east-1/aws-cdk-user';
// CDK CLI output of a sandbox deploy that a service control policy stopped, with example identifiers.
const DENIED = [
	`${STACK}: deploying... [1/1]`,
	`${STACK}: creating stack...`,
	`❌  ${STACK} failed to deploy`,
	`‣ AccessDenied: User: ${DEPLOY_ROLE} is not authorized to perform: cloudformation:CreateStack on resource: arn:aws:cloudformation:us-east-1:123456789012:stack/${STACK}/* with an explicit deny in a service control policy: arn:aws:organizations::777788889999:policy/o-exampleorgid/service_control_policy/p-examplepolicyid123`,
];
// An unrelated failure. The CDK CLI's note after it names AccessDenied as an example.
const UNRELATED = [
	`${STACK} | 0/3 | 10:00:01 AM | CREATE_FAILED           | AWS::S3::Bucket                      | Assets (Assets1A2B3C4D) Resource handler returned message: "my-app-assets already exists (Service: S3, Status Code: 409)"`,
	`❌  ${STACK} failed to deploy`,
	'   CloudTrail delivery can lag up to 15 minutes behind the failure; re-run `cdk diagnose` in a few minutes to check for additional control-plane errors (e.g. AccessDenied).',
];

describe('startSandbox — guidance after a failed deploy', () => {
	let tmp: string;
	let appDir: string;

	before(() => {
		tmp = realpathSync(mkdtempSync(join(tmpdir(), 'blocks-sandbox-denial-')));
		appDir = join(tmp, 'app');
		for (const dir of ['app/cdk-blocks', 'app/node_modules', 'home', 'bin']) mkdirSync(join(tmp, dir), { recursive: true });
		writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'fixture-app', type: 'module' }));
		symlinkSync(
			dirname(fileURLToPath(import.meta.resolve('tsx/package.json'))),
			join(appDir, 'node_modules', 'tsx'),
		);
		writeFileSync(join(appDir, 'cdk-blocks', 'index.ts'), `export const api = { hello: async () => 'hi' };\n`);
		writeFileSync(join(appDir, 'cdk-blocks', 'index.cdk.ts'), `import './index.js';\n`);
		writeFileSync(
			join(tmp, 'fake-npm.mjs'),
			`import { mkdirSync, writeFileSync } from 'node:fs';
if (process.argv.includes('synth')) {
  mkdirSync('.cdk-blocks-sandbox/cdk.out', { recursive: true });
  const stack = { type: 'aws:cloudformation:stack', environment: 'aws://unknown-account/us-east-1' };
  writeFileSync('.cdk-blocks-sandbox/cdk.out/manifest.json', JSON.stringify({ artifacts: { [process.env.FAKE_STACK]: stack } }));
} else {
  writeFileSync('deployed', '');
  process.stderr.write(process.env.FAKE_CDK_OUTPUT);
  process.exitCode = 1;
}
`,
		);
		writeFileSync(join(tmp, 'bin', 'npm'), `#!/bin/sh\nexec node "${join(tmp, 'fake-npm.mjs')}" "$@"\n`);
		chmodSync(join(tmp, 'bin', 'npm'), 0o755);
		writeFileSync(
			join(tmp, 'run-sandbox.mjs'),
			`import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { startSandbox } from ${JSON.stringify(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'sandbox.js')).href)};
const cloudFormation = createServer((req, res) => {
  req.resume();
  const status = existsSync('deployed') ? process.env.STATUS_AFTER : process.env.STATUS_BEFORE;
  res.writeHead(status ? 200 : 400, { 'content-type': 'text/xml' });
  res.end(
    status
      ? '<DescribeStacksResponse><DescribeStacksResult><Stacks><member><StackStatus>' + status + '</StackStatus></member></Stacks></DescribeStacksResult></DescribeStacksResponse>'
      : '<ErrorResponse><Error><Type>Sender</Type><Code>ValidationError</Code><Message>Stack with id ' + process.env.FAKE_STACK + ' does not exist</Message></Error></ErrorResponse>',
  );
});
await new Promise((resolve) => cloudFormation.listen(0, '127.0.0.1', resolve));
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:' + cloudFormation.address().port;
await startSandbox({ backendPath: 'cdk-blocks/index.cdk.ts', deployOnly: true }).catch((e) => console.log('THREW ' + e.message));
cloudFormation.closeAllConnections();
cloudFormation.close();
`,
		);
	});

	after(() => rmSync(tmp, { recursive: true, force: true }));

	/** The stderr of a sandbox run whose deploy fails with `output`. `before`: the stack's status before it; unset: no stack. */
	function failedDeploy(output: string[], status: { before?: string; after: string }): string {
		rmSync(join(appDir, 'deployed'), { force: true });
		const run = spawnSync(process.execPath, [join(tmp, 'run-sandbox.mjs')], {
			cwd: appDir,
			// No Region, so the credential check is skipped; the stack's own Region is in the assembly.
			env: {
				PATH: [join(tmp, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
				HOME: join(tmp, 'home'),
				CDK_DISABLE_CLI_TELEMETRY: '1',
				BLOCKS_LOG_LEVEL: 'normal',
				AWS_EC2_METADATA_DISABLED: 'true',
				AWS_ACCESS_KEY_ID: 'AKIAEXAMPLEFIXTURE',
				AWS_SECRET_ACCESS_KEY: 'fixture-secret',
				FAKE_STACK: STACK,
				FAKE_CDK_OUTPUT: `${output.join('\n')}\n`,
				STATUS_BEFORE: status.before ?? '',
				STATUS_AFTER: status.after,
			},
			encoding: 'utf-8',
			timeout: 60_000,
			killSignal: 'SIGKILL',
		});
		assert.match(run.stdout, /THREW npm exec cdk -- deploy .* exited with code 1/, run.stderr);
		return run.stderr;
	}

	const NO_DESTROY = "Don't destroy the sandbox to recover: that deletes its data";

	it('explains a denial, and warns against destroying a sandbox that existed before', () => {
		const stderr = failedDeploy(DENIED, { before: 'UPDATE_COMPLETE', after: 'UPDATE_FAILED' });
		assert.match(
			stderr,
			/⚠️ {2}AWS denied a request during `npm run sandbox`\.\n {3}An AWS Organizations policy [^\n]*\n {3}Signing in again[^\n]*\n\n❌ Deployment failed\./,
		);
		assert.ok(stderr.includes(NO_DESTROY), stderr);
		assert.doesNotMatch(stderr, /sandbox:destroy/);
	});

	it('does not explain an unrelated failure as a denial, and still protects an existing sandbox', () => {
		const stderr = failedDeploy(UNRELATED, { before: 'CREATE_COMPLETE', after: 'UPDATE_FAILED' });
		assert.doesNotMatch(stderr, /AWS denied a request/);
		assert.ok(stderr.includes(NO_DESTROY), stderr);
		assert.doesNotMatch(stderr, /sandbox:destroy/);
	});

	it('keeps the destroy advice for a sandbox that this run created', () => {
		const stderr = failedDeploy(UNRELATED, { after: 'CREATE_FAILED' });
		assert.match(stderr, /npm run sandbox:destroy\s+# tears the failed stack down/);
		assert.ok(!stderr.includes(NO_DESTROY), stderr);
	});
});
