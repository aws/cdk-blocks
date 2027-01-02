// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * When a dropped client socket is opened again (internal). No Node-only imports:
 * both client middlewares, which also run in the browser, share this.
 */

/**
 * Reconnect attempts within one outage before the client gives up: a quick one,
 * then five after waits of 31 to 46.5 seconds in total. Without the quick one,
 * all six back off, with waits of 32 to 48 seconds. The time each attempt takes
 * to fail comes on top, and nothing limits it for a socket that stalls.
 */
export const MAX_RECONNECT = 6;

/**
 * The same while the browser reports no network. The report can be wrong, so attempts go on and end, but only after
 * waits of 68 to 103 minutes in total.
 */
export const MAX_RECONNECT_OFFLINE = 22;

/** Longest backoff before jitter: it bounds the wait for the next attempt when no `online` event comes. Only attempts past {@link MAX_RECONNECT} reach it. */
const MAX_BACKOFF_MS = 300_000;

/** The quick attempt is spread over this window, so clients cut together do not all connect at once. */
const QUICK_RETRY_WINDOW_MS = 500;

/** At most one quick attempt per connection in this time, so a socket that connects and drops in a loop is retried at the backoff pace. */
const QUICK_RETRY_EVERY_MS = 30_000;

export interface ReconnectState {
	/** Attempts made in the current outage; the middleware sets it to 0 when the outage is over. */
	reconnectAttempts: number;
	/** When the last quick attempt was scheduled (epoch milliseconds). */
	quickRetryAt?: number;
}

/** Whether the browser says the page has no network. False where nothing says so (Node, React Native, workers). */
export function reportsOffline(): boolean {
	return typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * Calls `online` when the page gets its network back and `visible` when it is shown again. Does nothing outside a
 * browser page. Calling it again with the same functions adds nothing.
 */
export function onReturn(online: () => void, visible: () => void): void {
	if (typeof window === 'undefined' || typeof document === 'undefined') return;
	if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') return;
	window.addEventListener('online', online);
	document.addEventListener('visibilitychange', visible);
}

/**
 * Counts one more attempt and returns the wait before it, in milliseconds.
 * Jitter only lengthens the backoff: shortening it would give up sooner on a
 * server that is down, and try it more often.
 */
export function nextReconnectDelay(state: ReconnectState): number {
	const attemptsBefore = state.reconnectAttempts++;
	if (attemptsBefore === 0) {
		const now = Date.now();
		if (state.quickRetryAt === undefined || now - state.quickRetryAt >= QUICK_RETRY_EVERY_MS) {
			state.quickRetryAt = now;
			return Math.random() * QUICK_RETRY_WINDOW_MS;
		}
	}
	const backoffMs = Math.min(1000 * 2 ** Math.max(0, attemptsBefore - 1), MAX_BACKOFF_MS);
	return backoffMs * (1 + Math.random() / 2);
}
