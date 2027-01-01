// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Makes OpenNext compare a revalidated tag with the time a cache entry's render
 * started, not with the time the entry was stored.
 *
 * OpenNext takes S3's `LastModified` as the age of an entry. A page that read
 * its data before a `revalidateTag()` call and was stored after it then counts
 * as newer than the call, and stays up for its whole `revalidate` time. S3 also
 * reports whole seconds only, too coarse for two calls in quick succession.
 * The `revalidate` time still counts from `LastModified`: counted from the start
 * of the render, an entry that takes longer to render than that is never fresh.
 *
 * {@link trackRenderTimes} wraps the two caches OpenNext publishes on
 * `globalThis`. The generated `open-next.config.ts` calls it from the
 * `cdnInvalidation` override, which OpenNext resolves after both caches and
 * before the first request.
 *
 * Runtime code, copied as a single file into the server function: no imports.
 *
 * @module
 */

/** An entry as OpenNext's incremental cache returns it. */
interface CacheEntry {
	value?: { renderStartedAt?: number };
	lastModified?: number;
}

/** A row of OpenNext's tag cache: registers a tag for a key, or marks it revalidated. */
interface TagRow {
	tag: string;
	path: string;
	revalidatedAt?: number;
	stale?: number;
	expire?: number;
}

/** The OpenNext globals used here. */
export interface OpenNextGlobals {
	__openNextAls: { getStore(): { isISRRevalidation?: boolean } | undefined };
	incrementalCache: {
		get(key: string, type?: string): Promise<CacheEntry | null>;
		set(key: string, value: object, type?: string): Promise<void>;
	};
	tagCache: {
		getLastModified(key: string, lastModified?: number): Promise<number>;
		isStale(key: string, lastModified?: number): Promise<boolean>;
		writeTags(rows: TagRow[]): Promise<void>;
	};
}

interface RequestTimes {
	/** When the request first read each key: the render that stores it starts after that. */
	reads: Map<string, number>;
	/** When it first read a page. An on-demand render reads only the page, not its data entries. */
	pageRead?: number;
	/** `lastModified` of the entries read so far, to the start of their render. */
	starts: Map<number, number>;
}

const isPage = (type?: string): boolean => type === undefined || type === 'cache';

/**
 * Wrap OpenNext's incremental cache and tag cache in place.
 *
 * @param openNext the object holding OpenNext's caches (`globalThis` in the server function)
 * @param invalidateKeys removes the pages of these cache keys from the CDN; leave it out without a CDN
 */
export function trackRenderTimes(openNext: OpenNextGlobals, invalidateKeys?: (keys: string[]) => Promise<void>): void {
	const { incrementalCache, tagCache } = openNext;
	const requests = new WeakMap<object, RequestTimes>();

	const requestTimes = (): RequestTimes | undefined => {
		const store = openNext.__openNextAls.getStore();
		if (!store) return undefined;
		let times = requests.get(store);
		if (!times) {
			times = { reads: new Map(), starts: new Map() };
			requests.set(store, times);
		}
		return times;
	};

	// The tag cache gets only an entry's `lastModified`, under a key that can be
	// another one than the entry's, so that value is what identifies the entry.
	const renderStart = (lastModified?: number): number | undefined =>
		lastModified === undefined ? undefined : (requestTimes()?.starts.get(lastModified) ?? lastModified);

	openNext.incrementalCache = {
		...incrementalCache,
		async get(key, type) {
			const times = requestTimes();
			if (times) {
				const now = Date.now();
				if (!times.reads.has(key)) times.reads.set(key, now);
				if (isPage(type)) times.pageRead ??= now;
			}
			const entry = await incrementalCache.get(key, type);
			if (times && entry?.lastModified !== undefined) {
				const start = entry.value?.renderStartedAt ?? entry.lastModified;
				// Entries stored in the same second share a `lastModified`: the oldest render decides.
				times.starts.set(entry.lastModified, Math.min(start, times.starts.get(entry.lastModified) ?? start));
			}
			return entry;
		},
		async set(key, value, type) {
			const times = requestTimes();
			const renderStartedAt = times?.reads.get(key) ?? times?.pageRead ?? Date.now();
			await incrementalCache.set(key, { ...value, renderStartedAt }, type);
			// The response with this page can reach the CDN after the invalidation of a
			// call made during the render, so the CDN would keep it. The revalidation
			// function's own requests put nothing in the CDN.
			if (!invalidateKeys || !isPage(type) || openNext.__openNextAls.getStore()?.isISRRevalidation) return;
			try {
				const revalidated =
					(await tagCache.getLastModified(key, renderStartedAt)) === -1 ||
					(await tagCache.isStale(key, renderStartedAt));
				if (revalidated) await invalidateKeys([key]);
			} catch (e) {
				// The page is stored: OpenNext must still register its tags.
				console.error(`Failed to invalidate ${key} in the CDN`, e);
			}
		},
	};

	openNext.tagCache = {
		...tagCache,
		getLastModified: (key, lastModified) => tagCache.getLastModified(key, renderStart(lastModified)),
		isStale: (key, lastModified) => tagCache.isStale(key, renderStart(lastModified)),
		// OpenNext registers the tags of a new `'use cache'` entry without a time, which
		// DynamoDB stores as revalidated now: after the entry's start, so it would run
		// again. 1 is the time OpenNext gives the tags of every other new entry.
		writeTags: (rows) =>
			tagCache.writeTags(
				rows.map((row) =>
					row.revalidatedAt === undefined && row.stale === undefined && row.expire === undefined
						? { ...row, revalidatedAt: 1 }
						: row,
				),
			),
	};
}
