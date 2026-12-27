// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * @aws-cdk-blocks/bb-realtime/mock-middleware
 *
 * Self-registering client middleware for local dev.
 * Hydrates { __blocks: 'realtime/channel' } descriptors into
 * live channel clients over the local dev server's WebSocket.
 */

import { registerMiddleware } from '@aws-cdk-blocks/core/client';
import { blocksError, brandBlocksError } from '@aws-cdk-blocks/core';
import { poolKey, principalOfToken } from './pool-key.js';
import type { RealtimeChannelDescriptor, RealtimeSubscription, SubscribeOptions, DisconnectReason } from './types.js';

/** Callback for receiving realtime messages. */
export type MessageHandler<T = unknown> = (message: T) => void;

/**
 * Client-side realtime channel handle.
 * Returned by middleware hydration of `{ __blocks: 'realtime/channel' }` descriptors.
 */
export interface RealtimeChannelClient<T = unknown> {
	subscribe(handler: MessageHandler<T>): RealtimeSubscription;
	subscribe(options: SubscribeOptions<T>): RealtimeSubscription;
}

// ── WebSocket client — keyed by wsUrl ───────────────────────────────────────

interface PendingSubscribe {
	resolve: () => void;
	reject: (err: Error) => void;
}

const connections = new Map<string, {
	ws: WebSocket | undefined;
	isConnected: boolean;
	reconnectAttempts: number;
	subscriptions: Map<string, Set<MessageHandler>>;
	/** Channel token per channel, replayed on (re)subscribe so the server can authorize. */
	channelTokens: Map<string, string | undefined>;
	pendingSubs: { channel: string; token?: string }[];
	pendingMessages: string[];
	pendingEstablished: Map<string, PendingSubscribe[]>;
	/** onDisconnect handlers per channel, as in aws-middleware, so one channel ending notifies only its own handlers. */
	disconnectHandlers: Map<string, Set<(reason: DisconnectReason) => void>>;
	/** Registered onReconnect callbacks (called after a reconnect resubscribes). */
	reconnectHandlers: Set<() => void>;
	/**
	 * Per-channel token-refresh fns, set from `SubscribeOptions.refresh`, because channels share one connection.
	 * Called before each reconnect, never on the initial connect. Deleted when the channel's last handler
	 * unsubscribes or the server rejects the channel.
	 */
	refreshers: Map<string, () => Promise<RealtimeChannelDescriptor>>;
	/** Pending reconnect timer, tracked so it can be cleared on teardown. */
	reconnectTimer?: ReturnType<typeof setTimeout>;
	/**
	 * Set by `__resetConnectionsForTest`. A torn-down connection must never reconnect: a re-armed timer or a
	 * resurrected pool entry would keep the event loop alive and hang `node --test`.
	 */
	tornDown?: boolean;
	/**
	 * Connect token, sent in the socket URL so the dev server learns which principal
	 * (if any) the connection belongs to, as `$connect` does on AWS. Refreshed on reconnect.
	 */
	connectToken?: string;
	/** The endpoint to open; the pool is keyed by `poolKey(url, connectToken)`, which is what the functions below call `wsUrl`. */
	url?: string;
}>();

const MAX_RECONNECT = 5;
const MAX_DELAY_MS = 30_000;
/**
 * Per-channel refresh deadline (mirrors aws-middleware). A refresh fetch that
 * HANGS at the moment a reconnect fires would otherwise leave the connection
 * with no socket and no reconnect timer — wedged forever. Racing each refresher
 * against this timeout converts a hang into a per-channel REJECTION that feeds
 * the allSettled rejected→fallback / all-failed→backoff path, so MAX_RECONNECT
 * still bounds it.
 */
const REFRESH_TIMEOUT_MS = 15_000;

/**
 * Race a channel's refresh against REFRESH_TIMEOUT_MS so a hung fetch cannot
 * wedge the reconnect (mirrors aws-middleware). On timeout the returned promise
 * REJECTS, feeding the allSettled rejected→fallback / all-failed→backoff path.
 * The timer is ALWAYS cleared on settle so no dangling handle keeps
 * `node --test` alive.
 */
function withRefreshTimeout(refreshing: Promise<RealtimeChannelDescriptor>): Promise<RealtimeChannelDescriptor> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<RealtimeChannelDescriptor>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(blocksError('ConnectionFailedException', `channel refresh timed out after ${REFRESH_TIMEOUT_MS}ms`));
		}, REFRESH_TIMEOUT_MS);
	});
	return Promise.race([refreshing, timeout]).finally(() => { if (timer) { clearTimeout(timer); } });
}

function getOrCreateConnection(wsUrl: string, url?: string, connectToken?: string) {
	let conn = connections.get(wsUrl);
	if (!conn) {
		conn = {
			url,
			connectToken,
			ws: undefined,
			isConnected: false,
			reconnectAttempts: 0,
			subscriptions: new Map(),
			channelTokens: new Map(),
			pendingSubs: [],
			pendingMessages: [],
			pendingEstablished: new Map(),
			disconnectHandlers: new Map(),
			reconnectHandlers: new Set(),
			refreshers: new Map(),
			tornDown: false,
		};
		connections.set(wsUrl, conn);
	}
	return conn;
}

function doConnect(wsUrl: string, isReconnect = false) {
	const conn = getOrCreateConnection(wsUrl);
	// As in aws-middleware, a reconnect re-mints every live channel's token BEFORE opening the socket. A failed
	// refresh falls back to the stored token; only when all fail, report 'error' and back off.
	const channelsToRefresh = isReconnect
		? [...conn.subscriptions.keys()].filter((ch) => conn.refreshers.has(ch))
		: [];
	if (channelsToRefresh.length > 0) {
		Promise.allSettled(channelsToRefresh.map((ch) => withRefreshTimeout(conn.refreshers.get(ch)!())))
			.then((results) => {
				// A teardown can land while the refreshes are in flight, and a DIFFERENT live conn may own the key by
				// now (a reset followed by a new subscribe), so compare by identity. Going on would resurrect a pooled
				// entry and re-arm timers, or report a disconnect on a conn this stale refresh has no claim to.
				const c = connections.get(wsUrl);
				if (!c || c !== conn || c.tornDown || c.subscriptions.size === 0) { return; }
				// Apply every FULFILLED, well-formed descriptor's token. A channel whose
				// refresh rejected or resolved malformed (fails the isRealtimeDescriptor /
				// string-token guard) keeps its stored token as a fallback.
				let anyApplied = false;
				for (let i = 0; i < results.length; i++) {
					const result = results[i];
					// `results` is aligned by position with `channelsToRefresh`. As in aws-middleware, a descriptor for
					// a DIFFERENT channel counts as a failed refresh, so a misconfigured `refresh` fails locally.
					if (
						result.status === 'fulfilled'
						&& isRealtimeDescriptor(result.value)
						&& typeof result.value.token === 'string'
						&& result.value.channel === channelsToRefresh[i]
						&& c.subscriptions.has(result.value.channel)
						&& (typeof result.value.connectToken !== 'string' || principalOfToken(result.value.connectToken) === principalOfToken(c.connectToken ?? ''))
					) {
						c.channelTokens.set(result.value.channel, result.value.token);
						if (typeof result.value.connectToken === 'string') c.connectToken = result.value.connectToken;
						anyApplied = true;
					}
				}
				if (!anyApplied) {
					// Reopening with only stale tokens would hide the error that production reports.
					for (const hs of c.disconnectHandlers.values()) { hs.forEach(h => { try { h('error'); } catch {} }); }
					scheduleReconnect(wsUrl);
					return;
				}
				openMockSocket(wsUrl, isReconnect);
			});
		return;
	}
	openMockSocket(wsUrl, isReconnect);
}

function openMockSocket(wsUrl: string, isReconnect = false) {
	const conn = getOrCreateConnection(wsUrl);
	try {
		const endpoint = conn.url ?? wsUrl;
		conn.ws = new WebSocket(conn.connectToken ? `${endpoint}?token=${encodeURIComponent(conn.connectToken)}` : endpoint);
		// Per-socket guard so a single drop notifies onDisconnect exactly ONCE even when
		// the runtime fires onerror immediately followed by onclose (abnormal closure) —
		// matching aws-middleware.ts's disconnectNotified dedupe. A fresh socket gets a
		// fresh flag on each (re)connect, so the NEXT drop still notifies.
		let disconnectNotified = false;
		const notifyDisconnect = (reason: DisconnectReason): void => {
			if (disconnectNotified) { return; }
			disconnectNotified = true;
			for (const hs of conn.disconnectHandlers.values()) { hs.forEach(h => { try { h(reason); } catch {} }); }
		};
		conn.ws.onopen = () => {
			conn.isConnected = true;
			conn.reconnectAttempts = 0;
			for (const ch of conn.subscriptions.keys()) {
				conn.ws!.send(JSON.stringify({ action: 'subscribe', channel: ch, token: conn.channelTokens.get(ch) }));
			}
			for (const { channel, token } of conn.pendingSubs) {
				if (!conn.subscriptions.has(channel)) {
					conn.ws!.send(JSON.stringify({ action: 'subscribe', channel, token }));
				}
			}
			conn.pendingSubs.length = 0;
			for (const msg of conn.pendingMessages) { conn.ws!.send(msg); }
			conn.pendingMessages.length = 0;
			// Unlike aws-middleware, the mock does not track resubscribe confirmation: onReconnect fires once every
			// resubscribe frame has been sent.
			if (isReconnect) {
				conn.reconnectHandlers.forEach(h => { try { h(); } catch {} });
			}
		};
		// Channels whose expired token is being renewed in place (see the `token_expired` branch below).
		const renewing = new Set<string>();
		conn.ws.onmessage = (event) => {
			try {
				const data = JSON.parse(event.data as string);
				if (data.type === 'subscribe_success' && data.channel) {
					const pending = conn.pendingEstablished.get(data.channel);
					if (pending) {
						pending.forEach(p => { p.resolve(); });
						conn.pendingEstablished.delete(data.channel);
					}
				} else if (data.type === 'error' && data.channel && data.code === 'token_expired' && !conn.pendingEstablished.has(data.channel) && conn.refreshers.has(data.channel) && !renewing.has(data.channel)) {
					// Parity with aws-middleware: a live subscription whose channel token expired
					// renews in place when the channel has a `refresh` function (no disconnect,
					// no `onReconnect`); if the renewal fails the channel is dropped as rejected.
					const channel: string = data.channel;
					const ws = conn.ws;
					renewing.add(channel);
					void withRefreshTimeout(conn.refreshers.get(channel)!()).then((fresh) => {
						if (conn.tornDown || conn.ws !== ws || ws?.readyState !== WebSocket.OPEN || !conn.subscriptions.has(channel)) { return; }
						if (!isRealtimeDescriptor(fresh) || typeof fresh.token !== 'string' || fresh.channel !== channel) { throw new Error('malformed descriptor'); }
						// A descriptor for a different user cannot be applied to this socket (as in aws-middleware).
						if (typeof fresh.connectToken === 'string' && principalOfToken(fresh.connectToken) !== principalOfToken(conn.connectToken ?? '')) { throw new Error('principal mismatch'); }
						conn.channelTokens.set(channel, fresh.token);
						if (typeof fresh.connectToken === 'string') conn.connectToken = fresh.connectToken;
						ws.send(JSON.stringify({ action: 'subscribe', channel, token: fresh.token }));
					}).catch(() => {
						if (conn.tornDown || conn.ws !== ws) { return; }
						ws?.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ type: 'error', channel, code: 'renewal_failed', message: data.message }) }));
					}).finally(() => { renewing.delete(channel); });
				} else if (data.type === 'error' && data.channel) {
					const pending = conn.pendingEstablished.get(data.channel);
					if (pending) {
						const err = new Error(data.message || 'Subscription rejected');
						err.name = 'ConnectionFailedException';
						// Client-side rejection: consumers match on `err.name` via
						// isBlocksError, so the wire-safe brand is inert here (it only
						// matters at the server RPC serializer). Kept for consistency
						// with the server throw sites, and harmless — the name carries.
						brandBlocksError(err);
						pending.forEach(p => { p.reject(err); });
						conn.pendingEstablished.delete(data.channel);
					}
					// Remove the subscription entry since it was rejected
					conn.subscriptions.delete(data.channel);
					conn.channelTokens.delete(data.channel);
					// A rejected channel is gone — drop its refresher too.
					conn.refreshers.delete(data.channel);
					// The server ended a LIVE subscription (token expired or access revoked): surface it, as aws-middleware does.
					if (!pending && typeof data.code === 'string') { conn.disconnectHandlers.get(data.channel)?.forEach(h => { try { h('error'); } catch {} }); }
					// The channel is gone, so its handlers must not fire again on a later drop.
					conn.disconnectHandlers.delete(data.channel);
				} else if (data.type === 'message' && data.channel) {
					const handlers = conn.subscriptions.get(data.channel);
					if (handlers) {
						handlers.forEach(h => { try { h(data.data); } catch (e) { console.error('[Realtime] Handler error:', e); } });
					}
				}
			} catch (e) { console.error('[Realtime] Parse error:', e); }
		};
		conn.ws.onclose = () => {
			// Reconnect on ANY close code: a drop can arrive as 1000/1005 as well as 1001/1006. scheduleReconnect
			// tells a teardown from a drop.
			conn.isConnected = false;
			// Keep the handlers registered, so a second drop on the same subscription notifies again.
			notifyDisconnect('unknown');
			scheduleReconnect(wsUrl);
		};
		conn.ws.onerror = (e) => {
			console.error('[Realtime] WS error:', e);
			notifyDisconnect('error');
		};
	} catch (e) { console.error('[Realtime] Connection error:', e); scheduleReconnect(wsUrl); }
}

function scheduleReconnect(wsUrl: string) {
	// Look the connection up, never create it: a stale timer or a late onclose must not resurrect a deleted entry.
	const conn = connections.get(wsUrl);
	if (!conn || conn.tornDown || conn.subscriptions.size === 0) return;
	if (conn.reconnectAttempts >= MAX_RECONNECT) return;
	conn.reconnectAttempts++;
	const delay = Math.min(1000 * 2 ** (conn.reconnectAttempts - 1), MAX_DELAY_MS);
	// A timer still armed from a previous schedule would fire a duplicate reconnect.
	if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); }
	conn.reconnectTimer = setTimeout(() => doConnect(wsUrl, true), delay);
}

/**
 * @internal Exposed for tests. Closes all client connections, clears pending
 * reconnect timers, and drops connection state so the module does not leak
 * sockets or timers across test files.
 */
export function __resetConnectionsForTest(): void {
	for (const conn of connections.values()) {
		// Set tornDown and detach onclose BEFORE close(), which fires onclose asynchronously: an attached handler
		// would schedule a reconnect after the map is cleared, and that timer would keep `node --test` from exiting.
		conn.tornDown = true;
		if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = undefined; }
		conn.subscriptions.clear();
		conn.channelTokens.clear();
		conn.disconnectHandlers.clear();
		conn.reconnectHandlers.clear();
		conn.refreshers.clear();
		if (conn.ws) {
			conn.ws.onmessage = null;
			conn.ws.onerror = null;
			conn.ws.onclose = null;
			try { conn.ws.close(); } catch {}
		}
	}
	connections.clear();
}

function ensureConnected(wsUrl: string) {
	const conn = getOrCreateConnection(wsUrl);
	if (conn.ws && (conn.isConnected || conn.reconnectAttempts < MAX_RECONNECT)) return;
	if (conn.reconnectAttempts >= MAX_RECONNECT) {
		conn.reconnectAttempts = 0;
		conn.ws = undefined;
	}
	doConnect(wsUrl);
}

function subscribeTo(wsUrl: string, channel: string, handler: MessageHandler, token?: string, onDisconnect?: (reason: DisconnectReason) => void, onReconnect?: () => void, refresh?: () => Promise<RealtimeChannelDescriptor>, connectToken?: string): RealtimeSubscription {
	// One socket per endpoint and principal (see poolKey); `key` is what the pool functions call `wsUrl`.
	const key = poolKey(wsUrl, connectToken ?? '');
	const conn = getOrCreateConnection(key, wsUrl, connectToken);
	ensureConnected(key);
	if (onDisconnect) {
		if (!conn.disconnectHandlers.has(channel)) conn.disconnectHandlers.set(channel, new Set());
		conn.disconnectHandlers.get(channel)!.add(onDisconnect);
	}
	if (onReconnect) conn.reconnectHandlers.add(onReconnect);
	if (refresh) conn.refreshers.set(channel, refresh);

	let establishedResolve: () => void;
	let establishedReject: (err: Error) => void;
	const established = new Promise<void>((resolve, reject) => {
		establishedResolve = resolve;
		establishedReject = reject;
	});

	const isNewChannel = !conn.subscriptions.has(channel);
	if (isNewChannel) {
		conn.subscriptions.set(channel, new Set());
		conn.channelTokens.set(channel, token);
	}
	// As in aws-middleware, on an open socket EVERY subscriber sends its own subscribe frame, or a second
	// subscriber's `established` would never resolve. Before the socket opens, onopen subscribes each stored channel
	// once and that reply resolves all of the channel's pending subscribers.
	if (conn.isConnected && conn.ws?.readyState === WebSocket.OPEN) {
		conn.ws.send(JSON.stringify({ action: 'subscribe', channel, token }));
	} else if (isNewChannel) {
		conn.pendingSubs.push({ channel, token });
	}

	if (!conn.pendingEstablished.has(channel)) {
		conn.pendingEstablished.set(channel, []);
	}
	conn.pendingEstablished.get(channel)!.push({ resolve: establishedResolve!, reject: establishedReject! });

	conn.subscriptions.get(channel)!.add(handler);

	return {
		unsubscribe() {
			if (onDisconnect) {
				try { onDisconnect('client'); } catch {}
				const ds = conn.disconnectHandlers.get(channel);
				if (ds) { ds.delete(onDisconnect); if (ds.size === 0) conn.disconnectHandlers.delete(channel); }
			}
			if (onReconnect) conn.reconnectHandlers.delete(onReconnect);
			const handlers = conn.subscriptions.get(channel);
			if (handlers) {
				handlers.delete(handler);
				if (handlers.size === 0) {
					conn.subscriptions.delete(channel);
					conn.channelTokens.delete(channel);
					conn.refreshers.delete(channel);
					if (conn.isConnected && conn.ws?.readyState === WebSocket.OPEN) {
						conn.ws!.send(JSON.stringify({ action: 'unsubscribe', channel }));
					}
				}
			}
		},
		established,
		// A getter, not a snapshot: every reconnect assigns a fresh conn.ws.
		get connection() { return conn.ws ?? undefined; },
	};
}

function isRealtimeDescriptor(data: unknown): data is RealtimeChannelDescriptor & { wsUrl: string; token?: string } {
	return typeof data === 'object' && data !== null
		&& (data as any).__blocks === 'realtime/channel'
		&& typeof (data as any).wsUrl === 'string';
}

/**
 * @internal Exposed for tests. Hydrates `{ __blocks: 'realtime/channel' }`
 * descriptors into live channel clients. Registered as response middleware
 * for production use via `registerMiddleware` below.
 *
 * The middleware runs on the result of every API call in the app, so it
 * walks arrays and plain objects to find nested descriptors. Every other
 * object comes back as a plain object with the same own enumerable keys
 * (a JSON key such as `"__proto__"` stays an ordinary key) and
 * `Object.prototype` as its prototype; primitives are returned unchanged.
 */
export function hydrate(data: unknown): unknown {
	if (isRealtimeDescriptor(data)) {
		const { channel, wsUrl, token } = data;
		return {
			subscribe(handlerOrOptions: MessageHandler | SubscribeOptions) {
				const handler = typeof handlerOrOptions === 'function' ? handlerOrOptions : handlerOrOptions.onMessage;
				const onDisconnect = typeof handlerOrOptions === 'function' ? undefined : handlerOrOptions.onDisconnect;
				const onReconnect = typeof handlerOrOptions === 'function' ? undefined : handlerOrOptions.onReconnect;
				const refresh = typeof handlerOrOptions === 'function' ? undefined : handlerOrOptions.refresh;
				return subscribeTo(wsUrl, channel, handler, token as string | undefined, onDisconnect, onReconnect, refresh, typeof data.connectToken === 'string' ? data.connectToken : undefined);
			},
		} satisfies RealtimeChannelClient;
	}
	if (Array.isArray(data)) return data.map(hydrate);
	if (typeof data === 'object' && data !== null) {
		// Object.fromEntries defines own data properties, so a JSON key named
		// `__proto__` stays a key instead of becoming the copy's prototype.
		return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, hydrate(v)]));
	}
	return data;
}

registerMiddleware({ onResponse: hydrate });
