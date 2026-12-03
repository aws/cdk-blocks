// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Run: node --test scripts/check-api-fresh.test.mjs

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { staleReports } from './check-api-fresh.mjs';

describe('staleReports', () => {
	const before = new Map([
		['packages/bb-a/API.md', 'h1'],
		['packages/bb-b/API.md', 'h2'],
	]);

	it('is empty when regeneration changed nothing, whatever Git says about the files', () => {
		assert.deepEqual(staleReports(before, new Map(before)), []);
	});

	it('names a report whose content changed', () => {
		const after = new Map(before).set('packages/bb-b/API.md', 'h3');
		assert.deepEqual(staleReports(before, after), ['packages/bb-b/API.md']);
	});

	it('names a report that regeneration created or removed', () => {
		const after = new Map([
			['packages/bb-a/API.md', 'h1'],
			['packages/bb-c/API.md', 'h4'],
		]);
		assert.deepEqual(staleReports(before, after), ['packages/bb-b/API.md', 'packages/bb-c/API.md']);
	});
});
