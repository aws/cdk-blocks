// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the todo page of the `default` and `react` templates shows after a
 * dropped connection, after its access to the channel ended, and after a
 * change that was not saved. Runs each
 * template's real frontend in happy-dom; only the generated `cdk-blocks`
 * client is replaced, by an in-memory backend.
 */

import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, describe, it, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';
import { type ComponentType, createElement } from 'react';
import ts from 'typescript';

const templatesDir = join(dirname(fileURLToPath(import.meta.url)), '../templates');

type Options = { onMessage: () => void; onReconnect?: () => void; onDisconnect?: (reason: string) => void };

function fakeBackend() {
	const todo = { todoId: 't1', title: 'apple', completed: false, priority: 2, version: 1 };
	const subscribers = new Set<Options>();
	const backend = {
		todo,
		subscribers,
		offline: false,
		subscribeCalls: 0,
		/** What the server does with a new subscription: keep it, end it once it is established, or refuse it. */
		answer: 'keep' as 'keep' | 'end' | 'refuse',
		/** The server ends every subscription, as it does when the channel token has expired. */
		endSubscriptions() {
			const ended = [...subscribers];
			subscribers.clear();
			for (const s of ended) s.onDisconnect?.('error');
		},
	};
	const change = async (fields: Partial<typeof todo>) => {
		if (backend.offline) throw new Error('offline');
		Object.assign(todo, fields);
		for (const s of subscribers) s.onMessage();
	};
	const api = {
		async subscribeTodos() {
			backend.subscribeCalls++;
			return {
				subscribe(handler: Options['onMessage'] | Options) {
					const options = typeof handler === 'function' ? { onMessage: handler } : handler;
					subscribers.add(options);
					if (backend.answer !== 'keep') setImmediate(backend.endSubscriptions);
					return {
						established: backend.answer === 'refuse' ? Promise.reject(new Error('refused')) : Promise.resolve(),
						unsubscribe: () => subscribers.delete(options),
					};
				},
			};
		},
		async listTodos() {
			if (backend.offline) throw new Error('offline');
			return [{ ...todo }];
		},
		toggleTodo: () => change({ completed: !todo.completed }),
		updatePriority: (_todoId: string, priority: number) => change({ priority }),
	};
	const signedIn = {
		state: 'signedIn',
		user: { userId: 'ada', username: 'ada', userSub: 'ada' },
		actions: [{ name: 'signOut', label: 'Sign Out', fields: [] }],
	};
	const authApi = { getAuthState: async () => signedIn, setAuthState: async () => signedIn };
	return { backend, api, authApi };
}

type Fake = ReturnType<typeof fakeBackend>;

let window: Window;
let workDir: string;
let loads = 0;

/** Compiles one template source file and imports it with `cdk-blocks` answered by `fake`. */
async function importTemplate<M>(source: string, fake: Fake): Promise<M> {
	const id = ++loads;
	Object.assign(globalThis, { [`__todoBackend${id}`]: fake });
	const client = join(workDir, `cdk-blocks-${id}.mjs`);
	writeFileSync(client, `export const { api, authApi } = globalThis.__todoBackend${id};\n`);
	const { outputText } = ts.transpileModule(readFileSync(join(templatesDir, source), 'utf8'), {
		compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
	});
	const code = outputText.replace(/from (['"])([^'"]+)\1/g, (_match, _quote, specifier: string) => {
		const url = specifier === 'cdk-blocks' ? pathToFileURL(client).href : import.meta.resolve(specifier);
		return `from '${url}'`;
	});
	const file = join(workDir, `template-${id}.mjs`);
	writeFileSync(file, code);
	return import(pathToFileURL(file).href);
}

/** Starts a template's page; returns how to take it down. */
const mount: Record<string, (fake: Fake) => Promise<() => void>> = {
	async default(fake) {
		document.body.innerHTML = '<div id="menu-bar"></div><div id="app"></div>';
		await importTemplate('default/src/index.ts', fake);
		return () => {};
	},
	async react(fake) {
		document.body.innerHTML = '<div id="root"></div>';
		const container = document.getElementById('root');
		assert.ok(container);
		// Loaded here because react-dom looks for a DOM when it is evaluated.
		const { createRoot } = await import('react-dom/client');
		const { App } = await importTemplate<{ App: ComponentType }>('react/src/App.tsx', fake);
		const root = createRoot(container);
		root.render(createElement(App));
		return () => root.unmount();
	},
};

/** Runs every pending response, message and render. Counts event-loop turns, so load can't make it flaky. */
async function settle() {
	for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
}

function control<E extends Element>(selector: string): E {
	const el = document.querySelector<E>(`li ${selector}`);
	assert.ok(el, `no ${selector}`);
	return el;
}
const checkbox = () => control<HTMLInputElement>('input[type=checkbox]');
const priority = () => control<HTMLSelectElement>('select');
const shown = () => ({ completed: checkbox().checked, priority: Number(priority().value) });

for (const template of ['default', 'react']) {
	describe(`${template} template todo list`, () => {
		let unmount = () => {};

		before(() => {
			workDir = mkdtempSync(join(tmpdir(), 'todo-live-'));
			window = new Window({ url: 'http://localhost/' });
			Object.assign(globalThis, {
				window,
				document: window.document,
				HTMLElement: window.HTMLElement,
				HTMLInputElement: window.HTMLInputElement,
				Event: window.Event,
				CustomEvent: window.CustomEvent,
				// There is no other tab to sign in or out, and Node's own channel would keep the process alive.
				BroadcastChannel: EventTarget,
			});
		});

		afterEach(() => unmount());

		after(async () => {
			rmSync(workDir, { recursive: true, force: true });
			await window.happyDOM.close();
		});

		async function open() {
			const fake = fakeBackend();
			unmount = await mount[template](fake);
			await settle();
			assert.strictEqual(fake.backend.subscribers.size, 1);
			assert.deepStrictEqual(shown(), { completed: false, priority: 2 });
			return fake.backend;
		}

		it('shows a change it missed while the connection was down', async () => {
			const backend = await open();
			Object.assign(backend.todo, { completed: true, priority: 1 });
			for (const s of backend.subscribers) s.onReconnect?.();
			await settle();
			assert.deepStrictEqual(shown(), { completed: true, priority: 1 });
		});

		/** Puts the page on a fake clock with every random wait at half its maximum; returns how to advance it. */
		function fakeClock(t: TestContext) {
			t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
			t.mock.method(Math, 'random', () => 0.5);
			return async (seconds: number) => {
				t.mock.timers.tick(seconds * 1000);
				await settle();
			};
		}

		it('subscribes again within a second each time its access to the channel ends', async (t) => {
			const advance = fakeClock(t);
			const backend = await open();
			for (let hour = 1; hour <= 8; hour++) {
				await advance(3600);
				backend.endSubscriptions();
				const missed = { completed: hour % 2 === 1, priority: 1 };
				Object.assign(backend.todo, missed);
				await advance(1);
				assert.strictEqual(backend.subscribers.size, 1, `subscriptions after hour ${hour}`);
				assert.deepStrictEqual(shown(), missed);

				backend.todo.priority = 3;
				for (const s of backend.subscribers) s.onMessage();
				await settle();
				assert.deepStrictEqual(shown(), { ...missed, priority: 3 });
			}
		});

		for (const answer of ['end', 'refuse'] as const) {
			it(`doubles the wait while the server's answer to every new subscription is "${answer}"`, async (t) => {
				const advance = fakeClock(t);
				const backend = await open();
				backend.answer = answer;
				backend.endSubscriptions();
				for (let second = 0; second < 120; second++) await advance(1);
				// The first page load, then retries after waits of 0.5, 1, 2, 4, 8, 16, 30 and 30 seconds.
				assert.strictEqual(backend.subscribeCalls, 9);
			});
		}

		it('goes back to the saved values when a change fails, and saves the next one', async () => {
			const backend = await open();
			backend.offline = true;
			checkbox().click();
			await settle();
			assert.deepStrictEqual(shown(), { completed: false, priority: 2 });
			// React only sees a value that is set through the prototype.
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(priority()), 'value')?.set?.call(priority(), '3');
			priority().dispatchEvent(new Event('change', { bubbles: true }));
			await settle();
			assert.deepStrictEqual(shown(), { completed: false, priority: 2 });

			backend.offline = false;
			checkbox().click();
			await settle();
			assert.deepStrictEqual(shown(), { completed: true, priority: 2 });
		});
	});
}
