// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Run: node --test scripts/ci/_template-allow-failure.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAllowFailure, splitFailures } from './_template-allow-failure.mjs';

const templates = ['default', 'nextjs', 'sql'];

describe('parseAllowFailure', () => {
	it('is empty without the flag', () => {
		assert.deepEqual([...parseAllowFailure(['--skip-publish'], templates)], []);
	});

	it('reads every named template', () => {
		assert.deepEqual([...parseAllowFailure(['--allow-failure', 'nextjs', '--skip-publish', '--allow-failure', 'sql'], templates)], ['nextjs', 'sql']);
	});

	it('refuses an unknown template or a missing name', () => {
		assert.throws(() => parseAllowFailure(['--allow-failure', 'gone'], templates), /no such template/);
		assert.throws(() => parseAllowFailure(['--allow-failure'], templates), /needs a template name/);
		assert.throws(() => parseAllowFailure(['--allow-failure', '--skip-publish'], templates), /needs a template name/);
	});
});

describe('splitFailures', () => {
	it('keeps every failure blocking when nothing is allowed', () => {
		assert.deepEqual(splitFailures(['nextjs (synth warnings)', 'sql'], new Set()), {
			blocking: ['nextjs (synth warnings)', 'sql'],
			allowedFailures: [],
			passedButAllowed: [],
		});
	});

	it('moves an allowed template out of the blocking list, whatever stage failed', () => {
		assert.deepEqual(splitFailures(['nextjs (synth warnings)', 'sql'], new Set(['nextjs'])), {
			blocking: ['sql'],
			allowedFailures: ['nextjs (synth warnings)'],
			passedButAllowed: [],
		});
	});

	it('lists an allowed template that passed, so the flag gets removed', () => {
		assert.deepEqual(splitFailures([], new Set(['nextjs'])), { blocking: [], allowedFailures: [], passedButAllowed: ['nextjs'] });
	});
});
