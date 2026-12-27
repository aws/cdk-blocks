// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Real-deploy coverage for the KVStore secure defaults: the `secure-items` store carries PITR
// with a narrowed recovery window *and* an index, so the GSI custom resource's UpdateTable and
// the durability settings must provision together on a live table. If they don't, the deploy
// fails before this file runs; these tests prove the deployed table and index are usable.
// Deliberately API-only: the exact on-table values (RecoveryPeriodInDays, SSEType, GSI status)
// are asserted at synth level in packages/bb-kv-store/src/index.cdk.test.ts.

import { describe, test } from 'node:test';
import assert from 'node:assert';
import type { api as apiType } from 'cdk-blocks';

function uid() { return `sec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`; }

export function kvStoreSecureDefaultsTests(getApi: () => typeof apiType) {
	describe('KVStore secure defaults (durable table + index)', () => {
		test('secure-items table (PITR + index) is readable and writable', async () => {
			const api = getApi();
			const pk = uid();
			await api.secureTablePut({ pk, sk: 'a' }, { data: 'hello', timestamp: 1000 });
			assert.deepStrictEqual(
				await api.secureTableGet({ pk, sk: 'a' }),
				{ pk, sk: 'a', data: 'hello', timestamp: 1000 },
			);
			await api.secureTablePut({ pk, sk: 'b' }, { data: 'world', timestamp: 2000 });
			assert.strictEqual((await api.secureTableGet({ pk, sk: 'b' }))?.data, 'world');
		});

		test('secure-items index query works (GSI custom resource + durability props coexist)', async () => {
			const api = getApi();
			const pk = uid();
			await api.secureTablePut({ pk, sk: 'x' }, { data: 'first', timestamp: 100 });
			await api.secureTablePut({ pk, sk: 'y' }, { data: 'second', timestamp: 200 });
			// Index reads are eventually consistent, so poll briefly for both writes to reach the index.
			const query = () => api.secureTableQuery({ index: 'byTimestamp', where: { pk: { equals: pk } } });
			let rows = await query();
			for (let attempt = 0; rows.length < 2 && attempt < 20; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 500));
				rows = await query();
			}
			assert.strictEqual(rows.length, 2);
			assert.deepStrictEqual(rows.map((r) => r.value.data).sort(), ['first', 'second']);
		});
	});
}
