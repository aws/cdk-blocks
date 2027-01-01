// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { type OpenNextGlobals, trackRenderTimes } from './nextjs_render_times.js';

const PAGE = `route-cache/APP_PAGE/${'3'.repeat(64)}/$/news`;
const DATA = 'b'.repeat(64);

/** In-memory caches with the times OpenNext's S3 and DynamoDB caches have, wrapped by `trackRenderTimes`. */
const openNext = (options: { cdn?: boolean } = {}) => {
	const objects = new Map<string, { value: object; lastModified: number }>();
	const tagTimes = new Map<string, number>();
	const invalidated: string[][] = [];
	const als = new AsyncLocalStorage<{ isISRRevalidation?: boolean }>();
	const globals: OpenNextGlobals = {
		__openNextAls: als,
		incrementalCache: {
			get: async (key) => objects.get(key) ?? null,
			set: async (key, value) => {
				// S3 reports `LastModified` in whole seconds.
				objects.set(key, { value, lastModified: Math.floor(Date.now() / 1000) * 1000 });
			},
		},
		tagCache: {
			getLastModified: async (key, lastModified = 0) =>
				(tagTimes.get(key) ?? 0) > lastModified ? -1 : lastModified,
			isStale: async (key, lastModified = 0) => (tagTimes.get(key) ?? 0) > lastModified,
			writeTags: async (rows) => {
				for (const row of rows) tagTimes.set(row.path, row.revalidatedAt ?? Date.now());
			},
		},
	};
	trackRenderTimes(
		globals,
		options.cdn
			? async (keys) => {
					invalidated.push(keys);
				}
			: undefined,
	);
	return {
		globals,
		objects,
		invalidated,
		request: <T>(run: () => Promise<T>, store: { isISRRevalidation?: boolean } = {}): Promise<T> =>
			als.run(store, run),
		revalidateTag: () => {
			for (const key of [PAGE, DATA]) tagTimes.set(key, Date.now());
		},
		/** Whether OpenNext renders the page again on the next request. */
		needsRender: (key = PAGE): Promise<boolean> =>
			als.run({}, async () => {
				const entry = await globals.incrementalCache.get(key, 'cache');
				return (
					(await globals.tagCache.getLastModified(key, entry?.lastModified)) === -1 ||
					(await globals.tagCache.isStale(key, entry?.lastModified))
				);
			}),
	};
};

void describe('trackRenderTimes', () => {
	beforeEach(() => mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_500 }));
	afterEach(() => mock.timers.reset());

	void it('renders a page again when its tag was revalidated between the start of its render and its store', async () => {
		const app = openNext();
		await app.request(async () => {
			await app.globals.incrementalCache.get(PAGE, 'cache');
			mock.timers.tick(1000);
			app.revalidateTag();
			mock.timers.tick(2000);
			await app.globals.incrementalCache.set(PAGE, { type: 'app' }, 'cache');
		});
		assert.strictEqual(await app.needsRender(), true);
	});

	void it('keeps a page that was rendered after the call, also within the same second', async () => {
		const app = openNext();
		app.revalidateTag();
		mock.timers.tick(100);
		await app.request(async () => {
			await app.globals.incrementalCache.get(PAGE, 'cache');
			mock.timers.tick(100);
			await app.globals.incrementalCache.set(PAGE, { type: 'app' }, 'cache');
		});
		assert.strictEqual(await app.needsRender(), false);
	});

	void it('takes the page read as the start of data that an on-demand render stores without reading it', async () => {
		const app = openNext();
		await app.request(async () => {
			await app.globals.incrementalCache.get(PAGE, 'cache');
			mock.timers.tick(1000);
			app.revalidateTag();
			mock.timers.tick(2000);
			await app.globals.incrementalCache.set(DATA, { kind: 'FETCH' }, 'fetch');
		});
		assert.strictEqual(await app.needsRender(DATA), true);
	});

	void it("keeps a new 'use cache' entry whose tags are registered after it is stored", async () => {
		const app = openNext();
		await app.request(async () => {
			await app.globals.incrementalCache.get(DATA, 'composable');
			mock.timers.tick(1000);
			await app.globals.incrementalCache.set(DATA, { tags: ['news'] }, 'composable');
			await app.globals.tagCache.writeTags([{ tag: 'news', path: DATA }]);
		});
		assert.strictEqual(await app.needsRender(DATA), false);
		mock.timers.tick(1);
		await app.globals.tagCache.writeTags([{ tag: 'news', path: DATA, expire: Date.now() }]);
		assert.strictEqual(await app.needsRender(DATA), true);
	});

	void it('takes the store time of an entry without a render time (from the build, or an earlier release)', async () => {
		const app = openNext();
		app.objects.set(PAGE, { value: { type: 'app' }, lastModified: Date.now() });
		assert.strictEqual(await app.needsRender(), false);
		mock.timers.tick(1);
		app.revalidateTag();
		assert.strictEqual(await app.needsRender(), true);
	});

	void it("leaves the entry's lastModified, which its revalidate time counts from, as it is", async () => {
		const app = openNext();
		await app.request(async () => {
			await app.globals.incrementalCache.get(PAGE, 'cache');
			mock.timers.tick(5000);
			await app.globals.incrementalCache.set(PAGE, { type: 'app' }, 'cache');
		});
		const entry = await app.request(() => app.globals.incrementalCache.get(PAGE, 'cache'));
		assert.strictEqual(entry?.lastModified, 1_800_000_005_000);
	});

	void it('invalidates the page again only when its tag was revalidated during a render that a visitor waited for', async () => {
		const app = openNext({ cdn: true });
		const render = (during: () => void, store?: { isISRRevalidation?: boolean }) =>
			app.request(async () => {
				await app.globals.incrementalCache.get(PAGE, 'cache');
				mock.timers.tick(1000);
				during();
				mock.timers.tick(1000);
				await app.globals.incrementalCache.set(PAGE, { type: 'app' }, 'cache');
			}, store);
		await render(() => {});
		await render(app.revalidateTag, { isISRRevalidation: true });
		assert.deepStrictEqual(app.invalidated, []);
		await render(app.revalidateTag);
		assert.deepStrictEqual(app.invalidated, [[PAGE]]);
	});
});
