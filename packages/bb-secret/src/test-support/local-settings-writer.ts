// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * One writer process of `local-settings-concurrency.test.ts`. Run in a project directory as
 * `node local-settings-writer.js <name> <count>`: it creates and writes `count` settings and
 * `count` secrets whose keys no other writer uses.
 *
 * It prints `ready` once loaded and waits for its stdin to close, so that the test can start
 * every writer at the same moment.
 */

import { once } from 'node:events';
import { AppSetting } from '@aws-cdk-blocks/bb-app-setting';
import { Scope } from '@aws-cdk-blocks/core';
import { Secret } from '../index.mock.js';

const [name, count] = [process.argv[2], Number(process.argv[3])];
const scope = new Scope(`writer-${name}`);

process.stdout.write('ready\n');
process.stdin.resume();
await once(process.stdin, 'end');

for (let i = 0; i < count; i++) {
	const setting = new AppSetting(scope, `setting-${i}`, { value: 'initial' });
	const secret = new Secret(scope, `secret-${i}`, { allowRuntimeWrite: true });
	await setting.put(`setting ${name} ${i}`);
	await secret.put(`secret ${name} ${i}`);
}
