// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { toolDirsUnder } from './local-sandbox.js';

describe('toolDirsUnder', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'local-sandbox-')));
	const home = join(root, 'home');
	const deepBin = join(home, '.local/share/mise/installs/node/22/bin');
	const shallowBin = join(home, '.local/bin');
	const outside = join(root, 'usr/bin');
	for (const dir of [deepBin, shallowBin, outside]) mkdirSync(dir, { recursive: true });
	after(() => rmSync(root, { recursive: true, force: true }));

	it('keeps only PATH entries inside home', () => {
		const dirs = toolDirsUnder(home, [outside, shallowBin, '/does/not/exist', 'relative/bin'].join(delimiter));
		assert.deepEqual(dirs, [shallowBin]);
	});

	it('adds the install folder above a deep bin, for tools symlinked into it', () => {
		const dirs = toolDirsUnder(home, deepBin);
		assert.deepEqual(dirs, [deepBin, join(home, '.local/share/mise/installs/node/22')]);
	});

	it('does not open the parent of a shallow bin', () => {
		const dirs = toolDirsUnder(home, shallowBin);
		assert.ok(!dirs.includes(join(home, '.local')));
	});

	it('does not open home itself', () => {
		assert.deepEqual(toolDirsUnder(home, home), []);
	});

	it('resolves a PATH entry that is a symlink to its real folder', () => {
		const link = join(root, 'linked-bin');
		symlinkSync(deepBin, link);
		assert.deepEqual(toolDirsUnder(home, link), [deepBin, join(home, '.local/share/mise/installs/node/22')]);
	});
});
