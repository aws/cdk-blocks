// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { isDeepStrictEqual } from 'node:util';
import { isBlocksError } from '@aws-cdk-blocks/core';
import { AppSettingErrors } from '@aws-cdk-blocks/bb-app-setting';
import type { api as apiType } from 'cdk-blocks';
import { checkContractCase, REMOTE_CONTRACT_CASES } from '../../../packages/bb-app-setting/src/test-support/contract.js';
import { getTestSupport } from './test-support.js';
import { pollUntil } from './poll-until.js';

export function appSettingTests(getApi: () => typeof apiType) {
  describe('AppSetting BB', () => {

    test('AppSetting - string setting returns initial value', async () => {
      const api = getApi();
      const { value } = await api.settingGetString();
      assert.strictEqual(value, 'https://api.example.com');
    });

    test('AppSetting - string setting put then get returns updated value', async () => {
      const api = getApi();
      await api.settingPutString('https://new-api.example.com');
      const { value } = await api.settingGetString();
      assert.strictEqual(value, 'https://new-api.example.com');
      // Restore original
      await api.settingPutString('https://api.example.com');
    });

    test('AppSetting - typed setting returns initial object', async () => {
      const api = getApi();
      const config = await api.settingGetTyped();
      assert.deepStrictEqual(config, { maxRetries: 3, timeout: 5000 });
    });

    test('AppSetting - typed setting put then get returns updated object', async () => {
      const api = getApi();
      await api.settingPutTyped({ maxRetries: 10, timeout: 30000 });
      const config = await api.settingGetTyped();
      assert.deepStrictEqual(config, { maxRetries: 10, timeout: 30000 });
      // Restore original
      await api.settingPutTyped({ maxRetries: 3, timeout: 5000 });
    });

    test('AppSetting - typed setting rejects invalid value', async () => {
      const api = getApi();
      await assert.rejects(
        () => api.settingPutTypedInvalid({ wrong: 'field' }),
        // Assert the rejection round-trips as a *branded* BB error over the
        // wire (so isBlocksError matches), not merely a message substring —
        // the wire sanitizer drops the raw message but preserves the name.
        (e: unknown) => isBlocksError(e, AppSettingErrors.ValidationFailed),
      );
    });

    test('AppSetting - numeric value round-trips without schema', async () => {
      const api = getApi();
      await api.settingPutNumber(0.7);
      const { value } = await api.settingGetNumber();
      assert.strictEqual(value, 0.7);
      assert.strictEqual(typeof value, 'number');
    });

    // A secret's value is not something to serve to any caller, so these read
    // and write it through the secret-gated `testSupport` namespace.
    test('AppSetting - secret setting returns a non-empty value', async () => {
      const { testSupport, secret } = await getTestSupport();
      const { value } = await testSupport.settingGetSecret(secret);
      assert.ok(typeof value === 'string');
      assert.ok(value.length > 0);
    });

    test('AppSetting - secret setting put then get returns updated value', async () => {
      const { testSupport, secret } = await getTestSupport();
      const original = (await testSupport.settingGetSecret(secret)).value;
      await testSupport.settingPutSecret(secret, 'my-real-api-key');
      const { value } = await testSupport.settingGetSecret(secret);
      assert.strictEqual(value, 'my-real-api-key');
      // Restore original
      await testSupport.settingPutSecret(secret, original);
    });

    test('AppSetting - secret setting rejects an empty value and keeps the stored one', async () => {
      const { testSupport, secret } = await getTestSupport();
      const before = (await testSupport.settingGetSecret(secret)).value;
      await assert.rejects(() => testSupport.settingPutSecret(secret, ''), /ValidationFailedException/);
      const { value } = await testSupport.settingGetSecret(secret);
      assert.strictEqual(value, before);
    });

    // The same table runs against the fake SSM in packages/bb-app-setting. Here it checks the fake's
    // rules against real SSM when the suite runs in a sandbox. The secret cases expect an account whose
    // default parameter tier is standard. Schema cases have their own tests above.
    const readExpected = async (read: () => Promise<{ value: unknown }>, expected?: unknown) =>
      (await pollUntil(read, (r) => expected === undefined || isDeepStrictEqual(r.value, expected))).value;
    for (const contractCase of REMOTE_CONTRACT_CASES.filter((c) => c.setting !== 'schema')) {
      test(`AppSetting - contract: ${contractCase.label}`, async () => {
        const api = getApi();
        if (contractCase.setting === 'plain') {
          await checkContractCase(contractCase, {
            get: (expected) => readExpected(() => api.settingGetContract(), expected),
            put: (value) => api.settingPutContract(value),
          });
          return;
        }
        const { testSupport, secret } = await getTestSupport();
        const readSecret = () => testSupport.settingGetSecret(secret);
        const original = (await readSecret()).value;
        try {
          await checkContractCase(contractCase, {
            get: (expected) => readExpected(readSecret, expected),
            put: (value) => testSupport.settingPutSecret(secret, String(value)),
          });
        } finally {
          await testSupport.settingPutSecret(secret, original);
          // The next case starts from a read of this setting.
          await readExpected(readSecret, original);
        }
      });
    }
  });
}
