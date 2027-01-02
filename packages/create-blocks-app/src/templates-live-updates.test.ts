// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the todo page of the `default` and `react` templates shows after a
 * dropped connection and after a change that was not saved. Runs each
 * template's real frontend in happy-dom; only the generated `cdk-blocks`
 * client is replaced, by an in-memory backend.
 */

import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window } from 'happy-dom';
import { type ComponentType, createElement } from 'react';
import ts from 'typescript';

const templatesDir = join(dirname(fileURLToPath(import.meta.url)), '../templates');

type Options = { onMessage: () => void; onReconnect?: () => void };

function fakeBackend() {
	const todo = { todoId: 't1', title: 'apple', completed: false, priority: 2, version: 1 };
	const subscribers = new Set<Options>();
	const backend = { todo, subscribers, offline: false };
	const change = async (fields: Partial<typeof todo>) => {
		if (backend.offline) throw new Error('offline');
		Object.assign(todo, fields);
		for (const s of subscribers) s.onMessage();
	};
	const api = {
		async subscribeTodos() {
			return {
				subscribe(handler: Options['onMessage'] | Options) {
					const options = typeof handler === 'function' ? { onMessage: handler } : handler;
					subscribers.add(options);
					return { established: Promise.resolve(), unsubscribe: () => subscribers.delete(options) };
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
