// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { TestContext } from 'node:test';

/**
 * Starts `Date.now()` at 0 for the test and makes each `setTimeout` advance it by its delay and fire at once.
 * `onAdvance` gets the new time before the timer fires; the timer waits for the promise it returns.
 */
export function fakeClock(t: TestContext, onAdvance?: (now: number) => void | Promise<void>): { readonly now: number } {
	const clock = { now: 0 };
	t.mock.method(Date, 'now', () => clock.now);
	t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms: number) => {
		clock.now += ms;
		Promise.resolve(onAdvance?.(clock.now)).then(fire);
	});
	return clock;
}
