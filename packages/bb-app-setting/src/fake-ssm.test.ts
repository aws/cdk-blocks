// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** How the fake SSM maps a parameter name to an entry of the local settings file. */

import assert from 'node:assert';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import { isBlocksError, Scope } from '@aws-cdk-blocks/core';
import * as sdk from '@aws-sdk/client-ssm';
import { FakeSsm } from './fake-ssm.js';
import { AppSetting, AppSettingErrors } from './index.mock.js';
import { AppSettingRuntime } from './runtime.js';

const DATA = join('.cdk-blocks', 'local', 'data');
const FILE = join(DATA, 'settings.json');
const stored = () => JSON.parse(readFileSync(FILE, 'utf8'));

let scope: Scope;
let n = 0;
beforeEach(() => {
	rmSync(DATA, { recursive: true, force: true });
	scope = new Scope(`fake${n++}`);
});

describe('the fake SSM', () => {
	test('keeps the value under the fullId of the setting, whatever its parameter name', async () => {
		const setting = new AppSetting(scope, 'flag', { name: `/named/${n}`, value: 'x' });
		assert.deepStrictEqual(stored(), { [setting.fullId]: 'x' });
		await setting.put('y');
		assert.deepStrictEqual(stored(), { [setting.fullId]: 'y' });
	});

	// Not as on AWS, where both read one parameter. See "Mock vs AWS Behavior Differences" in DESIGN.md.
	for (const first of ['created', 'existing'] as const) {
		test(`keeps a created setting and a fromExisting() one with its name apart (${first} first)`, async () => {
			const name = `/both/${n}`;
			const create = () => new AppSetting(scope, 'created', { name, value: 'x' });
			const refer = () => AppSetting.fromExisting(scope, 'existing', { name });
			const early = first === 'created' ? create() : refer();
			const late = first === 'created' ? refer() : create();
			const [created, existing] = first === 'created' ? [early, late] : [late, early];
			assert.deepStrictEqual([await created.get(), await existing.get()], ['x', '']);
			await created.put('created value');
			await existing.put('existing value');
			assert.deepStrictEqual(stored(), {
				[early.fullId]: `${first} value`,
				[late.fullId]: `${first === 'created' ? 'existing' : 'created'} value`,
			});
			assert.deepStrictEqual([await created.get(), await existing.get()], ['created value', 'existing value']);
		});
	}

	test('fromExisting() returns the value already stored under its fullId', async () => {
		const name = `/both/${n}`;
		mkdirSync(DATA, { recursive: true });
		writeFileSync(FILE, JSON.stringify({ [`${scope.fullId}-existing`]: 'set by hand' }));
		new AppSetting(scope, 'created', { name, value: 'x' });
		const existing = AppSetting.fromExisting(scope, 'existing', { name, secret: true });
		assert.strictEqual(await existing.get(), 'set by hand');
	});

	test('keeps two settings with one parameter name apart', async () => {
		const name = `/shared/${n}`;
		const a = new AppSetting(scope, 'a', { name, value: 'a' });
		const b = new AppSetting(scope, 'b', { name, value: 'b' });
		await a.put('a2');
		assert.deepStrictEqual([await a.get(), await b.get()], ['a2', 'b']);
	});

	test('answers with the initial value while the file is missing', async () => {
		const setting = new AppSetting(scope, 'flag', { value: { on: true } });
		rmSync(FILE);
		assert.deepStrictEqual(await setting.get(), { on: true });
	});

	test('answers ParameterNotFound for a name it does not know', async () => {
		const setting = new Scope('unknown', { parent: scope });
		const ssm = new FakeSsm(setting, `/other/${n}`, 'x');
		const runtime = new AppSettingRuntime(setting, { value: 'x' }, { client: ssm, commands: () => sdk });
		await assert.rejects(runtime.get(), (error: unknown) => {
			assert.ok(isBlocksError(error, AppSettingErrors.ParameterNotFound), String(error));
			assert.ok(error.cause instanceof sdk.ParameterNotFound);
			return true;
		});
	});
});
