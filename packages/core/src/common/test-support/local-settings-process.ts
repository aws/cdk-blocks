// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A process that writes the local settings store, for `local-settings-store.test.ts`.
 *
 * - `hold <dir> <key> <gate>`: read the store inside an update, print `holding`, and finish the
 *   update (setting `key`) only when the file `gate` exists.
 * - `write <dir> <name> <count>`: print `ready`, wait for stdin to close, then set `count` keys
 *   that no other process sets.
 */

import { once } from 'node:events';
import { existsSync, writeSync } from 'node:fs';
import { updateLocalEntries } from '../local-settings-store.js';

const [command, dir, name, arg] = process.argv.slice(2) as [string, string, string, string];

if (command === 'hold') {
	await updateLocalEntries(dir, (files) => {
		const settings = files.open();
		writeSync(1, 'holding\n');
		while (!existsSync(arg)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		settings.set(name, 'held');
	});
} else {
	process.stdout.write('ready\n');
	process.stdin.resume();
	await once(process.stdin, 'end');
	for (let i = 0; i < Number(arg); i++) await updateLocalEntries(dir, (files) => files.open().set(`${name}-${i}`, i));
}
