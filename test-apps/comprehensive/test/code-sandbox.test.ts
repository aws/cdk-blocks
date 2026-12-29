// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, test } from 'node:test';
import assert from 'node:assert';
import type { api as apiType } from 'cdk-blocks';
import { getTestSupport } from './test-support.js';

/**
 * E2E tests for the CodeSandbox Building Block. Exercised by the shared suite in
 * e2e.test.ts against local (dev server), sandbox and production via
 * BLOCKS_TEST_ENV. These represent real customer usage — no type casts.
 *
 * Running commands is not something to offer any caller, so the app exposes
 * the sandbox only on the secret-gated `testSupport` namespace.
 */
export function codeSandboxTests(_getApi: () => typeof apiType) {
  describe('CodeSandbox BB', () => {
    test('CodeSandbox - files go in, a command runs in cwd with env, output comes back', async () => {
      const { testSupport, secret } = await getTestSupport();
      const result = await testSupport.sandboxRun(
        secret,
        [{ path: 'app/main.js', content: 'console.log(process.env.GREETING, 6 * 7); console.error("to stderr"); process.exit(3);' }],
        'node main.js',
        'app',
      );
      assert.strictEqual(result.exitCode, 3);
      assert.strictEqual(result.output, 'hello 42\nto stderr\n');
      assert.strictEqual(result.timedOut, false);
      assert.strictEqual(result.outputTruncated, false);
      // File paths are relative to the session's home directory, whatever the command's cwd.
      assert.match(result.written ?? '', /^console\.log/);
      assert.strictEqual(result.missing, null);
    });

    test('CodeSandbox - readFile returns what writeFiles wrote', async () => {
      const { testSupport, secret } = await getTestSupport();
      const result = await testSupport.sandboxRun(secret, [{ path: 'notes.txt', content: 'héllo' }], 'cat notes.txt');
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.output, 'héllo');
      assert.strictEqual(result.written, 'héllo');
    });

    test('CodeSandbox - a command past timeoutSeconds is stopped', async () => {
      const { testSupport, secret } = await getTestSupport();
      const result = await testSupport.sandboxTimeout(secret);
      assert.strictEqual(result.timedOut, true);
      assert.strictEqual(result.exitCode, null);
    });

    test('CodeSandbox - attach finds an open session; a closed one is gone', async () => {
      const { testSupport, secret } = await getTestSupport();
      const result = await testSupport.sandboxLifecycle(secret);
      assert.strictEqual(result.readViaAttach, 'kept');
      assert.strictEqual(result.attachAfterClose, true);
      assert.strictEqual(result.afterClose, 'SessionNotFound');
      const minutesLeft = (Date.parse(result.expiresAt) - Date.now()) / 60_000;
      assert.ok(minutesLeft > 0 && minutesLeft <= 2, `expiresAt is about 2 minutes ahead (${minutesLeft})`);
    });
  });
}
