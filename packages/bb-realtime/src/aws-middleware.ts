// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * @aws-cdk-blocks/bb-realtime/aws-middleware
 *
 * Self-registering client middleware for AWS (production).
 * Hydrates { __blocks: 'realtime/channel' } descriptors into live channel
 * clients over a plain WebSocket to API Gateway.
 *
 * Uses a single shared WebSocket per API Gateway endpoint, multiplexing
 * channel subscriptions with per-subscribe auth tokens. Sends periodic
 * keep-alive pings to prevent the 10-minute idle timeout.
 */

import { registerMiddleware } from '@aws-cdk-blocks/core/client';
import { blocksError, brandBlocksError } from '@aws-cdk-blocks/core';
import type { RealtimeChannelDescriptor, RealtimeSubscription, SubscribeOptions, DisconnectReason } from './types.js';
import { poolKey, principalOfToken } from './pool-key.js';

/** Callback for receiving realtime messages. */
export type MessageHandler<T = unknown> = (message: T) => void;

/** Client-side realtime channel handle. */
export interface RealtimeChannelClient<T = unknown> {
	subscribe(handler: MessageHandler<T>): RealtimeSubscription;
	subscribe(options: SubscribeOptions<T>): RealtimeSubscription;
}

// ── Keep-alive interval (~9 minutes, under 10-min idle timeout) ─────────────

const KEEP_ALIVE_MS = 9 * 60 * 1000;

// ── Auto-reconnect caps (mirrors mock-middleware.ts) ────────────────────────

// The cap is per outage, not per session: reconnectAttempts resets once a resubscribe settles (see
// settleResubscribe). 5 attempts with min(1000·2^(n-1), 30_000) backoff spend about 31s, enough for a transient
// blip. A longer outage is better surfaced to the app, which can fetch the channel and subscribe again, than
// hidden behind minutes of silent backoff.
/** Maximum reconnect attempts within a SINGLE outage before giving up (reset per settled resubscribe). */
const MAX_RECONNECT = 5;
/** Ceiling for exponential backoff between reconnect attempts. */
const MAX_DELAY_MS = 30_000;
/**
 * Per-channel refresh deadline. A refresh that never settles would leave the connection with no socket and no
 * reconnect timer, and a later subscribe() that joins it would never settle its `established`.
 */
const REFRESH_TIMEOUT_MS = 15_000;

// ── Shared connection pool — keyed by wsUrl ─────────────────────────────────

interface PendingSubscribe {
	resolve: () => void;
	reject: (err: Error) => void;
}

interface Connection {
	ws: WebSocket | undefined;
	connected: boolean;
	/** API Gateway endpoint, retained so a reconnect can rebuild the socket URL. */
	wsUrl: string;
	/** Key of this connection in the pool (see {@link poolKey}). */
	key: string;
	/** Connection-level auth token, replayed in the URL on every (re)connect. */
	connectToken: string;
	/** Per-channel message handlers. */
	subscriptions: Map<string, Set<MessageHandler>>;
	/** Per-channel auth token, replayed on resubscribe after a reconnect. */
	channelTokens: Map<string, string>;
	/** Per-channel established promise callbacks. */
	pendingEstablished: Map<string, PendingSubscribe[]>;
	/** Keep-alive interval handle. */
	keepAliveTimer: ReturnType<typeof setInterval> | null;
	/** Per-channel onDisconnect callbacks — keyed by channel so a drop/rejection notifies only that channel's owners. */
	disconnectHandlers: Map<string, Set<(reason: DisconnectReason) => void>>;
	/** Per-channel onReconnect callbacks — keyed by channel so only a channel that actually re-confirmed fires its own onReconnect. */
	reconnectHandlers: Map<string, Set<() => void>>;
	/**
	 * Per-channel token-refresh fns, set from `SubscribeOptions.refresh` and called before each reconnect (never on
	 * the initial open). Channels share one connection, so a single fn would re-mint one channel's token and leave
	 * the others replaying a stale one. Deleted when the channel's last handler unsubscribes or its resubscribe is
	 * rejected, so a dead channel is never refreshed.
	 */
	refreshers: Map<string, () => Promise<RealtimeChannelDescriptor>>;
	/** Consecutive reconnect attempts since the last successful open. */
	reconnectAttempts: number;
	/** Pending reconnect timer, tracked so it can be cleared on teardown. */
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	/** Channels awaiting resubscribe confirmation after a reconnect; when it drains, onReconnect fires. `null` outside a reconnect. */
	resubscribePending: Set<string> | null;
	/**
	 * Set TRUE only on a client-initiated teardown (unsubscribe of the last
	 * channel, `__resetConnectionsForTest`, or the MAX_RECONNECT give-up path).
	 * This is the intent signal for `ws.onclose`: the close CODE cannot tell an
	 * expected teardown from an unexpected drop (a legitimate mid-connection drop
	 * the client did not cause can arrive as 1000/1005 just as easily as
	 * 1001/1006), so only the client knows it meant to close. `onclose` treats a
	 * close as terminal iff this is true (or nothing is left to reconnect for),
	 * and otherwise reconnects on ANY code — mirroring mock-middleware.ts's
	 * tornDown/subscriptions.size guard.
	 */
	intentionalClose: boolean;
	/**
	 * Set on a deliberate teardown (last-channel unsubscribe, terminal close, give-up at the retry cap, the
	 * all-stale resubscribe teardown in `settleResubscribe`, or `__resetConnectionsForTest`). A torn-down connection
	 * must never reopen, so the `refresh()` continuation in `openSocket` checks this.
	 */
	tornDown?: boolean;
}

const connections = new Map<string, Connection>();


function getOrCreateConnection(wsUrl: string, connectToken: string): Connection {
	const key = poolKey(wsUrl, connectToken);
	let conn = connections.get(key);
	if (conn) {
		return conn;
	}


	conn = {
		ws: undefined,
		connected: false,
		wsUrl,
		key,
		connectToken,
		subscriptions: new Map(),
		channelTokens: new Map(),
		pendingEstablished: new Map(),
		keepAliveTimer: null,
		disconnectHandlers: new Map(),
		reconnectHandlers: new Map(),
		refreshers: new Map(),
		reconnectAttempts: 0,
		reconnectTimer: null,
		resubscribePending: null,
		intentionalClose: false,
		tornDown: false,
	};
	connections.set(key, conn);

	openSocket(conn, false);
	return conn;
}

/**
 * Apply a freshly-minted descriptor to the connection before a reconnect opens
 * its socket. Updates the connect token (validated at `$connect`, carried in the
 * socket URL) and the per-channel token (validated at subscribe). If the fresh
 * descriptor changes the endpoint URL, re-key the pool entry so lookups and
 * teardown keyed by `wsUrl` still resolve this connection. Narrowed via the
 * existing descriptor type guard so the access is cast-free.
 *
 * Returns `true` when a well-formed descriptor was applied, `false` when the
 * descriptor is MALFORMED (fails `isRealtimeDescriptor` — e.g. missing
 * connect/channel token) OR fails channel-membership validation (its `channel`
 * is not the `expectedChannel` it was refreshed for, or that channel is no
 * longer subscribed). On `false` the stored tokens are left untouched, and the
 * caller MUST NOT proceed to open a socket with the stale tokens; it should
 * treat this like a refresh failure (see `openSocket`).
 */
function applyFreshDescriptor(conn: Connection, expectedChannel: string, fresh: RealtimeChannelDescriptor): boolean {
	if (!isRealtimeDescriptor(fresh)) { return false; }
	// The descriptor must be for the channel it was fetched for (not, for example, the short conversationId instead
	// of the full `{fullId}/chunks/{id}` path), and that channel must still be subscribed. Otherwise its token would
	// be stored under a dead key and the real channel would replay its stale one.
	if (fresh.channel !== expectedChannel || !conn.subscriptions.has(fresh.channel)) { return false; }
	// A descriptor for a different user cannot be applied to this socket, which is tied to the principal of its
	// connect token. Treat it as a refresh failure so the channel drops and the app's next subscribe opens
	// the right socket.
	if (principalOfToken(fresh.connectToken) !== principalOfToken(conn.connectToken)) { return false; }
	if (fresh.wsUrl !== conn.wsUrl) {
		// If another live connection already owns the fresh endpoint's key, keep the current key: overwriting would
		// evict that connection from the pool. The tokens below are still refreshed.
		const newKey = poolKey(fresh.wsUrl, conn.connectToken);
		const existing = connections.get(newKey);
		if (!existing || existing === conn) {
			connections.delete(conn.key);
			conn.wsUrl = fresh.wsUrl;
			conn.key = newKey;
			connections.set(newKey, conn);
		}
	}
	conn.connectToken = fresh.connectToken;
	conn.channelTokens.set(fresh.channel, fresh.token);
	return true;
}

/**
 * Race a channel's refresh against REFRESH_TIMEOUT_MS, so that a hung fetch rejects and MAX_RECONNECT still
 * applies. The timer is always cleared, so no dangling handle keeps `node --test` alive.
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

/**
 * Open (or re-open) the shared WebSocket for a connection. The initial open is synchronous; a reconnect first
 * re-mints tokens if any live channel has a `refresh` fn.
 *
 * The refreshes must settle before `new WebSocket(...)`: the connect token (~2h) is in the socket URL and is
 * validated at `$connect`, the channel tokens (~1h) at subscribe. A channel whose refresh fails falls back to its
 * stored token. Only when every refresh fails is the reconnect a failure: onDisconnect('error'), then backoff.
 */
function openSocket(conn: Connection, isReconnect: boolean): void {
	const channelsToRefresh = isReconnect
		? [...conn.subscriptions.keys()].filter((channel) => conn.refreshers.has(channel))
		: [];
	if (channelsToRefresh.length > 0) {
		Promise.allSettled(channelsToRefresh.map((channel) => withRefreshTimeout(conn.refreshers.get(channel)!())))
			.then((results) => {
				// A teardown can land while the refreshes are in flight. Unless this connection still owns its pool key
				// and has subscribers, reopening would create a zombie socket, and scheduling a reconnect could evict
				// whatever now owns the key. Check BEFORE applyFreshDescriptor, which may re-key the pool.
				if (conn.tornDown || connections.get(conn.key) !== conn || conn.subscriptions.size === 0) { return; }
				let anyApplied = false;
				for (let i = 0; i < results.length; i++) {
					const result = results[i];
					// `results` is aligned by position with `channelsToRefresh`.
					if (result.status === 'fulfilled' && applyFreshDescriptor(conn, channelsToRefresh[i], result.value)) {
						anyApplied = true;
					}
				}
				// One fresh descriptor is enough to reopen: its connect token is instance-scoped, and the other
				// channels fall back to their stored tokens.
				if (!anyApplied) {
					for (const hs of conn.disconnectHandlers.values()) { hs.forEach(h => { try { h('error'); } catch {} }); }
					scheduleReconnect(conn);
					return;
				}
				// Re-check AFTER applyFreshDescriptor: it may have re-keyed the pool,
				// and (defensively) a synchronous handler could have torn the
				// connection down. Only construct the socket if still live + pooled.
				if (conn.tornDown || connections.get(conn.key) !== conn || conn.subscriptions.size === 0) { return; }
				constructSocket(conn, true);
			});
		return;
	}
	constructSocket(conn, isReconnect);
}

/**
 * Construct the shared WebSocket from the current `conn.wsUrl`/`conn.connectToken` and wire up its handlers. On a
 * reconnect, a channel's onReconnect fires once the server re-confirms that channel.
 */
function constructSocket(conn: Connection, isReconnect: boolean): void {
	const wsUrl = conn.wsUrl;
	const url = `${wsUrl}?token=${encodeURIComponent(conn.connectToken)}`;
	const ws = new WebSocket(url);
	conn.ws = ws;

	// One drop can fire onerror and then onclose (a 1006 does), so notify once per socket. A fresh socket gets a
	// fresh flag, because onDisconnect must fire on every drop.
	let disconnectNotified = false;
	// Socket-wide drop: notify EVERY channel's onDisconnect handlers exactly once per
	// socket (deduped), because a socket close affects all multiplexed channels.
	const notifyDisconnect = (reason: DisconnectReason): void => {
		if (disconnectNotified) { return; }
		disconnectNotified = true;
		for (const handlers of conn.disconnectHandlers.values()) {
			handlers.forEach(h => { try { h(reason); } catch {} });
		}
	};
	// A rejected resubscribe (a stale token) must not report 'error' to healthy channels on the same connection.
	const notifyChannelDisconnect = (channel: string, reason: DisconnectReason): void => {
		conn.disconnectHandlers.get(channel)?.forEach(h => { try { h(reason); } catch {} });
	};

	// Settle one channel of the post-reconnect resubscribe set. A rejected channel gets no onReconnect: it was just
	// removed, so its owner would backfill once and then get no live messages.
	const settleResubscribe = (channel: string, succeeded: boolean): void => {
		if (!conn.resubscribePending?.has(channel)) { return; }
		conn.resubscribePending.delete(channel);
		if (succeeded) {
			// Fire only THIS channel's onReconnect — it is the one that re-confirmed.
			conn.reconnectHandlers.get(channel)?.forEach(h => { try { h(); } catch {} });
		}
		if (conn.resubscribePending.size === 0) {
			conn.resubscribePending = null;
			// Every channel got an answer, so this outage is over whatever the answers were. A socket that reopens but
			// never confirms a resubscribe does not get here, and still exhausts MAX_RECONNECT.
			conn.reconnectAttempts = 0;
			// If every resubscribe was rejected, the socket is open with no subscribers, and the keep-alive pings
			// prevent the idle close that would trigger a teardown. Tear down here, or the connection leaks.
			if (conn.subscriptions.size === 0) {
				if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); conn.keepAliveTimer = null; }
				if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
				conn.intentionalClose = true; // deliberate teardown of a now-subscriber-less connection
				// 5th deliberate-teardown path (see the `tornDown` docstring): mark torn
				// down so a refresh() continuation still in flight from a prior reconnect
				// cannot reopen this now subscriber-less connection.
				conn.tornDown = true;
				conn.connected = false;
				if (conn.ws) {
					conn.ws.onmessage = null;
					conn.ws.onerror = null;
					conn.ws.onclose = null;
					try { conn.ws.close(); } catch {}
				}
				// Delete-by-identity (BLOCKING): only drop the pool entry if THIS conn
				// still owns its wsUrl key, so a stale conn never evicts whatever live
				// connection has since taken over the same key. Mirrors unsubscribe (which
				// deletes by identity) and both scheduleReconnect teardown branches.
				if (connections.get(conn.key) === conn) { connections.delete(conn.key); }
			}
		}
	};

	ws.onopen = () => {
		conn.connected = true;
		// reconnectAttempts is deliberately NOT reset here but in settleResubscribe: a socket that opens and then
		// drops at once must still count toward the cap.
		const channels = [...conn.subscriptions.keys()];
		if (isReconnect) {
			conn.resubscribePending = new Set(channels);
		}
		for (const channel of channels) {
			ws.send(JSON.stringify({ action: 'subscribe', channel, token: conn.channelTokens.get(channel) }));
		}
		// (Re-)establish keep-alive on the current socket.
		if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); }
		conn.keepAliveTimer = setInterval(() => {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send(JSON.stringify({ action: 'ping' }));
			}
		}, KEEP_ALIVE_MS);
	};

	// Channels whose expired token is being renewed in place (see the `token_expired` branch below).
	const renewing = new Set<string>();

	ws.onmessage = (event) => {
		try {
			const msg = JSON.parse(event.data as string);
			if (msg.type === 'subscribe_success' && msg.channel) {
				const pending = conn.pendingEstablished.get(msg.channel);
				if (pending) {
					pending.forEach(p => { p.resolve(); });
					conn.pendingEstablished.delete(msg.channel);
				}
				// After a reconnect, fire onReconnect once every resubscribed
				// channel has been re-confirmed by the server.
				settleResubscribe(msg.channel, true);
			} else if (msg.type === 'error' && msg.channel && msg.code === 'token_expired' && !conn.pendingEstablished.has(msg.channel) && conn.refreshers.has(msg.channel) && !renewing.has(msg.channel)) {
				// The server ends a live subscription once its channel token has expired
				// (it re-checks on every keep-alive ping). A channel with a `refresh`
				// function renews in place: fetch a fresh descriptor and subscribe again
				// with the new token, with no disconnect and no `onReconnect`. If the
				// renewal fails, the channel is dropped like any other rejected one.
				const channel: string = msg.channel;
				renewing.add(channel);
				const refresher = conn.refreshers.get(channel)!;
				void withRefreshTimeout(refresher()).then((fresh) => {
					if (conn.tornDown || conn.ws !== ws || ws.readyState !== WebSocket.OPEN || !conn.subscriptions.has(channel)) { return; }
					if (!applyFreshDescriptor(conn, channel, fresh)) { throw new Error('malformed descriptor'); }
					ws.send(JSON.stringify({ action: 'subscribe', channel, token: conn.channelTokens.get(channel) }));
				}).catch(() => {
					// Re-enter the normal rejection path below, without the renewal code.
					if (conn.tornDown || conn.ws !== ws) { return; }
					ws.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ type: 'error', channel, message: msg.message }) }));
				}).finally(() => { renewing.delete(channel); });
			} else if (msg.type === 'error' && msg.channel) {
				const pending = conn.pendingEstablished.get(msg.channel);
				if (pending) {
					const err = new Error(msg.message || 'Subscription rejected');
					err.name = 'ConnectionFailedException';
					// Client-side rejection: consumers match on `err.name` via
					// isBlocksError, so the wire-safe brand is inert here (it only
					// matters at the server RPC serializer). Kept for consistency with
					// the server throw sites, and harmless — the name is what carries.
					brandBlocksError(err);
					pending.forEach(p => { p.reject(err); });
					conn.pendingEstablished.delete(msg.channel);
				}
				// After a long outage the replayed channel token (~1h TTL) may have expired;
				// `SubscribeOptions.refresh` avoids that. Notify only this channel: a stale sibling must not report
				// 'error' on healthy channels, and the per-socket notifyDisconnect would suppress the notification
				// for a later real drop on this socket.
				notifyChannelDisconnect(msg.channel, 'error');
				// Remove all per-channel state for the now-dead channel FIRST, so that
				// settleResubscribe's drain sees the accurate subscription count and can
				// tear down the connection if this was the last channel.
				conn.subscriptions.delete(msg.channel);
				conn.channelTokens.delete(msg.channel);
				conn.disconnectHandlers.delete(msg.channel);
				conn.reconnectHandlers.delete(msg.channel);
				conn.refreshers.delete(msg.channel);
				settleResubscribe(msg.channel, false);
			} else if (msg.type === 'message' && msg.channel) {
				const handlers = conn.subscriptions.get(msg.channel);
				if (handlers) {
					handlers.forEach(h => { try { h(msg.data); } catch {} });
				}
			} else if (msg.type === 'error' && !msg.channel) {
				// An error frame without a channel concerns the whole connection, so notify every channel's owner.
				notifyDisconnect('error');
			}
		} catch {}
	};

	ws.onerror = () => {
		// Do NOT reject pendingEstablished here: onclose follows, and if it reconnects, the resubscribe can still
		// resolve those promises. onclose rejects them when the close is terminal.
		notifyDisconnect('error');
	};

	ws.onclose = (event) => {
		conn.connected = false;
		if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); conn.keepAliveTimer = null; }
		// Close-code → onDisconnect reason. This mapping is INDEPENDENT of the
		// reconnect decision below: it only describes WHY the socket dropped for
		// the onDisconnect callback. 1001 = going away (GW/server timeout),
		// 1006 = abnormal closure, else (incl. 1000/1005) = unknown.
		const reason: DisconnectReason = event.code === 1001 ? 'timeout' : event.code === 1006 ? 'error' : 'unknown';
		notifyDisconnect(reason);
		// The close code cannot tell a teardown from a drop: a drop the client did not initiate can arrive as
		// 1000/1005 as well as 1001/1006. So the close is terminal only if the client meant it (`intentionalClose`) or
		// no subscriptions are left. Otherwise reconnect on any code, and keep disconnectHandlers (later drops must
		// still notify) and pendingEstablished (the resubscribe can still resolve it).
		if (conn.intentionalClose || conn.subscriptions.size === 0) {
			conn.disconnectHandlers.clear();
			const err = new Error('WebSocket closed');
			err.name = 'ConnectionFailedException';
			brandBlocksError(err);
			for (const pending of conn.pendingEstablished.values()) {
				pending.forEach(p => { p.reject(err); });
			}
			conn.pendingEstablished.clear();
			// Terminal close: mark torn down so a refresh() continuation in flight
			// (from a prior reconnect attempt) cannot reopen this dead connection.
			conn.tornDown = true;
			if (connections.get(conn.key) === conn) { connections.delete(conn.key); }
		} else {
			scheduleReconnect(conn);
		}
	};
}

/**
 * Schedule a reconnect after an unexpected drop, using exponential backoff
 * (min(1000·2^(n-1), MAX_DELAY_MS)) and giving up after MAX_RECONNECT attempts
 * so a persistently-failing endpoint does not spin forever.
 */
function scheduleReconnect(conn: Connection): void {
	// With no channels left, reconnectAttempts could never reset (that needs resubscribePending to drain), so the
	// connection would march to the cap even though each reopen succeeds. Tear it down instead.
	if (conn.subscriptions.size === 0) {
		if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); conn.keepAliveTimer = null; }
		if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
		conn.connected = false;
		conn.resubscribePending = null;
		// Deliberate teardown of a now-subscriber-less connection: mark intentional
		// (so a late onclose is classified terminal) and torn down (so any refresh()
		// continuation still in flight no-ops instead of reopening this dead conn).
		conn.intentionalClose = true;
		conn.tornDown = true;
		// Delete-by-identity (BLOCKING): only drop the pool entry if THIS conn still
		// owns its wsUrl key. A torn-down/stale conn reaching here (e.g. a late
		// refresh-failure continuation) must never evict whatever live connection has
		// since taken over the same wsUrl key.
		if (connections.get(conn.key) === conn) { connections.delete(conn.key); }
		return;
	}
	if (conn.reconnectAttempts >= MAX_RECONNECT) {
		// Tear down completely: a later subscribe() would keep reusing a zombie pool entry that never reconnects.
		const err = new Error('WebSocket reconnect failed after maximum attempts');
		err.name = 'ConnectionFailedException';
		brandBlocksError(err);
		for (const pending of conn.pendingEstablished.values()) {
			pending.forEach(p => { p.reject(err); });
		}
		conn.pendingEstablished.clear();
		for (const handlers of conn.disconnectHandlers.values()) {
			handlers.forEach(h => { try { h('error'); } catch {} });
		}
		conn.disconnectHandlers.clear();
		if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); conn.keepAliveTimer = null; }
		if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
		conn.connected = false;
		conn.resubscribePending = null;
		// Give-up is a deliberate, client-side teardown: mark the close intentional
		// so any late onclose on the dead socket is classified terminal, not
		// reconnected, and mark it torn down so a refresh() continuation still
		// awaiting cannot reopen after we have given up and dropped the pool entry.
		conn.intentionalClose = true;
		conn.tornDown = true;
		// Delete-by-identity (BLOCKING): same rationale as the subscriber-less branch
		// above — a stale conn must never evict a live owner of its wsUrl key.
		if (connections.get(conn.key) === conn) { connections.delete(conn.key); }
		return;
	}
	conn.reconnectAttempts++;
	const delay = Math.min(1000 * 2 ** (conn.reconnectAttempts - 1), MAX_DELAY_MS);
	// A timer still armed from a previous schedule would fire a duplicate reconnect.
	if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); }
	conn.reconnectTimer = setTimeout(() => openSocket(conn, true), delay);
}

/**
 * @internal Exposed for tests. Closes all client connections, clears pending
 * keep-alive and reconnect timers, and drops connection state so the module
 * does not leak sockets or timers across test files.
 */
export function __resetConnectionsForTest(): void {
	for (const conn of connections.values()) {
		// Flag torn down FIRST so any refresh() continuation still awaiting (from a
		// scheduled reconnect) no-ops instead of resurrecting this connection into
		// the pool and re-arming timers that would keep `node --test` alive.
		conn.tornDown = true;
		if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); conn.keepAliveTimer = null; }
		if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
		// Belt (intentionalClose) and suspenders (detach onclose below): mark this
		// a deliberate teardown so even a late/racing onclose is classified
		// terminal and cannot schedule a reconnect that would keep node --test alive.
		conn.intentionalClose = true;
		conn.subscriptions.clear();
		conn.channelTokens.clear();
		conn.disconnectHandlers.clear();
		conn.reconnectHandlers.clear();
		conn.refreshers.clear();
		conn.resubscribePending = null;
		if (conn.ws) {
			// Detach handlers first so the close does not schedule a reconnect.
			conn.ws.onmessage = null;
			conn.ws.onerror = null;
			conn.ws.onclose = null;
			try { conn.ws.close(); } catch {}
		}
	}
	connections.clear();
}

function subscribeTo(
	wsUrl: string,
	connectToken: string,
	channel: string,
	token: string,
	handler: MessageHandler,
	onDisconnect?: (reason: DisconnectReason) => void,
	onReconnect?: () => void,
	refresh?: () => Promise<RealtimeChannelDescriptor>,
): RealtimeSubscription {
	const conn = getOrCreateConnection(wsUrl, connectToken);

	if (!conn.subscriptions.has(channel)) {
		conn.subscriptions.set(channel, new Set());
	}
	conn.subscriptions.get(channel)!.add(handler);
	// Store the channel token so it can be replayed on resubscribe after a reconnect.
	conn.channelTokens.set(channel, token);
	// Register callbacks PER-CHANNEL so a drop/rejection/reconnect notifies only this
	// channel's owners, never a sibling multiplexed on the same connection.
	if (onDisconnect) {
		if (!conn.disconnectHandlers.has(channel)) { conn.disconnectHandlers.set(channel, new Set()); }
		conn.disconnectHandlers.get(channel)!.add(onDisconnect);
	}
	if (onReconnect) {
		if (!conn.reconnectHandlers.has(channel)) { conn.reconnectHandlers.set(channel, new Set()); }
		conn.reconnectHandlers.get(channel)!.add(onReconnect);
	}
	if (refresh) conn.refreshers.set(channel, refresh);

	let establishedResolve: () => void;
	let establishedReject: (err: Error) => void;
	const established = new Promise<void>((resolve, reject) => {
		establishedResolve = resolve;
		establishedReject = reject;
	});

	if (!conn.pendingEstablished.has(channel)) {
		conn.pendingEstablished.set(channel, []);
	}
	conn.pendingEstablished.get(channel)!.push({ resolve: establishedResolve!, reject: establishedReject! });

	// Subscribe now if the socket is open; otherwise onopen resubscribes every stored
	// channel from `subscriptions`/`channelTokens` (covers initial connect + reconnect),
	// so no separate pending queue is needed.
	if (conn.connected && conn.ws?.readyState === WebSocket.OPEN) {
		conn.ws.send(JSON.stringify({ action: 'subscribe', channel, token }));
	}

	return {
		unsubscribe() {
			if (onDisconnect) {
				try { onDisconnect('client'); } catch {}
				const ds = conn.disconnectHandlers.get(channel);
				if (ds) { ds.delete(onDisconnect); if (ds.size === 0) { conn.disconnectHandlers.delete(channel); } }
			}
			if (onReconnect) {
				const rs = conn.reconnectHandlers.get(channel);
				if (rs) { rs.delete(onReconnect); if (rs.size === 0) { conn.reconnectHandlers.delete(channel); } }
			}
			const handlers = conn.subscriptions.get(channel);
			if (handlers) {
				handlers.delete(handler);
				if (handlers.size === 0) {
					conn.subscriptions.delete(channel);
					conn.channelTokens.delete(channel);
					conn.refreshers.delete(channel);
					if (conn.connected && conn.ws?.readyState === WebSocket.OPEN) {
						conn.ws.send(JSON.stringify({ action: 'unsubscribe', channel }));
					}
				}
			}
			// Close shared connection if no subscriptions remain
			if (conn.subscriptions.size === 0 && conn.ws) {
				if (conn.keepAliveTimer) { clearInterval(conn.keepAliveTimer); conn.keepAliveTimer = null; }
				if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
				// Client-initiated teardown: mark the close intentional so onclose
				// (were it still attached, or if it races) classifies it terminal
				// rather than reconnecting. Detaching onclose below is the primary
				// guard; intentionalClose makes the intent explicit and no longer
				// relies on the old {1000,1005} close-code check to avoid reconnect.
				// Also mark torn down so a refresh() continuation still in flight
				// (from a prior reconnect) cannot reopen after this deliberate close.
				conn.intentionalClose = true;
				conn.tornDown = true;
				conn.ws.onmessage = null;
				conn.ws.onerror = null;
				conn.ws.onclose = null;
				conn.ws.close();
				conn.connected = false;
				// Remove pool entry so next subscribe creates a fresh connection
				for (const [url, c] of connections) {
					if (c === conn) { connections.delete(url); break; }
				}
			}
		},
		established,
		// A getter, not a snapshot: every reconnect assigns a fresh conn.ws.
		get connection() { return conn.ws ?? undefined; },
	};
}

// ── Hydration ───────────────────────────────────────────────────────────────

type AwsRealtimeDescriptor = RealtimeChannelDescriptor & {
	wsUrl: string;
	connectToken: string;
	token: string;
};

function isRealtimeDescriptor(data: unknown): data is AwsRealtimeDescriptor {
	return typeof data === 'object' && data !== null
		&& (data as any).__blocks === 'realtime/channel'
		&& typeof (data as any).wsUrl === 'string'
		&& typeof (data as any).connectToken === 'string'
		&& typeof (data as any).token === 'string';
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
		const { channel, wsUrl, connectToken, token } = data;
		return {
			subscribe(handlerOrOptions: MessageHandler | SubscribeOptions) {
				const handler = typeof handlerOrOptions === 'function' ? handlerOrOptions : handlerOrOptions.onMessage;
				const onDisconnect = typeof handlerOrOptions === 'function' ? undefined : handlerOrOptions.onDisconnect;
				const onReconnect = typeof handlerOrOptions === 'function' ? undefined : handlerOrOptions.onReconnect;
				const refresh = typeof handlerOrOptions === 'function' ? undefined : handlerOrOptions.refresh;
				return subscribeTo(wsUrl, connectToken, channel, token, handler, onDisconnect, onReconnect, refresh);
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
