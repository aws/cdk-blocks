// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/** Temporary directories for the CLI tests. It imports nothing of the CLI, so any test can use it. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The directories {@link tempDir} made in this test process, removed when it exits. */
const dirs: string[] = [];
process.once('exit', () => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A new directory under the system temporary directory, named `prefix` plus a
 * random suffix. It is removed when the test process exits, also after a failed
 * test, but not when a signal kills the process. A test may remove it sooner.
 */
export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
