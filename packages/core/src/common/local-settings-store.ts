// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The local settings store: `settings.json` in the local data directory, which holds every
 * `AppSetting` and `Secret` of a project, and the files kept next to it (`secret-versions.json`).
 *
 * Every reader and writer of these files goes through this module, so that what keeps the user's
 * data safe is written once:
 *
 * - An absent file reads as empty. A file that is not a JSON object throws and is left unchanged:
 *   reading it as empty would make the next write drop every other entry.
 * - A write encodes only the entries it sets. The others keep their text, because parsing and
 *   encoding them again changes values nobody edited: `-0` becomes `0`, `1e400` becomes `null` and
 *   an integer above 2^53 loses its low digits.
 * - A file is replaced by a rename, so a reader in another process sees the old file or the new one.
 * - A write holds a lock from its read to its rename, so two processes that write different entries
 *   at the same time both keep theirs. Reads take no lock.
 *
 * Writes wait for the lock without blocking the event loop. {@link seedLocalEntries} does block it,
 * because block constructors use it.
 *
 * The lock is a stable on-disk protocol. A project can run copies of this file from different releases
 * (its blocks from one, the admin UI from another), and they exclude each other only while they agree
 * on: the name of the lock file, the fields of its record ({@link LockOwner}), and the name of the lock
 * for removing a dead one (`<lock file>.<token>`). A copy that changes one of these loses writes, or
 * waits for a lock it cannot take over.
 *
 * `scripts/generate-local-settings-store.mjs` copies this file into the admin UI, which does not
 * depend on this package. Import only Node.js built-in modules here.
 */

import { randomUUID } from 'node:crypto';
import {
	closeSync,
	linkSync,
	openSync,
	readFileSync,
	readlinkSync,
	renameSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

/** The file that holds the current value of every setting and secret, by key. */
export const LOCAL_SETTINGS_FILE = 'settings.json';

/** Held while any file of the store is written, whichever file that is. */
const LOCK_FILE = `${LOCAL_SETTINGS_FILE}.lock`;

/** How long a write waits for another process's write before it fails. A write takes milliseconds. */
const LOCK_WAIT_MS = 5_000;

/**
 * A mock's JSON data file exists but is not a JSON object.
 *
 * Thrown instead of reading the file as empty: a block that read it as `{}`
 * and wrote one key back would drop every other key in the file. The file is
 * left unchanged so the user can fix or delete it.
 */
export class MockDataFileError extends Error {
	// Not branded via `brandBlocksError`: the message carries an absolute local
	// path that must not reach a client.
	override name = 'MockDataFileError';
}

/**
 * The lock of the local settings store could not be taken, so nothing was written.
 *
 * The message names the lock file and says when it is safe to delete it. Not branded, for the same
 * reason as {@link MockDataFileError}.
 */
export class MockDataLockError extends Error {
	override name = 'MockDataLockError';
}

// ── Entries of one file ─────────────────────────────────────────────────────

/** The entries of one file inside {@link updateLocalEntries}. Edits are written when the update ends. */
export class LocalEntries {
	readonly #raw: Map<string, string>;
	#changed = false;

	/** @internal Use {@link LocalSettingsUpdate.open}. `text` must be a JSON object. */
	constructor(text: string) {
		this.#raw = splitObjectEntries(text);
	}

	/** Whether an entry was set or removed. */
	get changed(): boolean {
		return this.#changed;
	}

	has(key: string): boolean {
		return this.#raw.has(key);
	}

	/** The JSON text of one entry as it is stored, or `undefined` when there is none. */
	getJson(key: string): string | undefined {
		return this.#raw.get(key);
	}

	/**
	 * Set one entry. The text is what `JSON.stringify` gives this entry inside the whole document, so a
	 * `toJSON(key)` method receives the entry's key rather than `''`, and a value `JSON.stringify` leaves
	 * out (`undefined`, or a `toJSON` that returns it) removes the entry.
	 *
	 * `indent` is the indentation of nested values: 2 by default, 0 for compact text.
	 */
	set(key: string, value: unknown, indent = 2): void {
		const encoded = splitObjectEntries(JSON.stringify({ [key]: value }, null, indent)).get(key);
		if (encoded === undefined) this.delete(key);
		else this.setJson(key, encoded);
	}

	/** Set one entry to JSON text that is already encoded. The text is stored as it is. */
	setJson(key: string, json: string): void {
		this.#raw.set(key, json);
		this.#changed = true;
	}

	/** Remove one entry, if it exists. */
	delete(key: string): void {
		if (this.#raw.delete(key)) this.#changed = true;
	}

	/** The document, one entry per line, laid out as `JSON.stringify(entries, null, 2)` does. */
	toString(): string {
		if (this.#raw.size === 0) return '{}';
		return `{\n${Array.from(this.#raw, ([key, raw]) => `  ${JSON.stringify(key)}: ${raw}`).join(',\n')}\n}`;
	}
}

/** Map each top-level key of a valid JSON object text to the raw text of its value. */
function splitObjectEntries(text: string): Map<string, string> {
	const entries = new Map<string, string>();
	let i = text.indexOf('{') + 1;
	const skipSpace = (): void => {
		while (i < text.length && /\s/.test(text[i] as string)) i++;
	};
	const readString = (): string => {
		const start = i;
		i++; // opening quote
		while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
		i++; // closing quote
		return text.slice(start, i);
	};
	for (;;) {
		skipSpace();
		if (text[i] === '}') break;
		if (text[i] === ',') {
			i++;
			continue;
		}
		const key = JSON.parse(readString()) as string;
		skipSpace();
		i++; // colon
		skipSpace();
		const start = i;
		const first = text[i];
		if (first === '"') {
			readString();
		} else if (first === '{' || first === '[') {
			let depth = 0;
			do {
				const c = text[i];
				if (c === '"') {
					readString();
					continue;
				}
				if (c === '{' || c === '[') depth++;
				else if (c === '}' || c === ']') depth--;
				i++;
			} while (depth > 0);
		} else {
			while (i < text.length && !/[\s,}]/.test(text[i] as string)) i++;
		}
		// A repeated key keeps its first position and takes the last value, as JSON.parse does.
		entries.set(key, text.slice(start, i));
	}
	return entries;
}

// ── Files ───────────────────────────────────────────────────────────────────

/** The text of a data file and the object it holds, or `undefined` when the file does not exist. */
function readJsonObject(path: string): { text: string; value: Record<string, unknown> } | undefined {
	const text = readIfPresent(path);
	if (text === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new MockDataFileError(
			`Local data file ${path} is not valid JSON (${(error as Error).message}). ` +
				'Fix or delete it; it was left unchanged so no data is lost.',
		);
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new MockDataFileError(
			`Local data file ${path} must contain a JSON object. ` +
				'Fix or delete it; it was left unchanged so no data is lost.',
		);
	}
	return { text, value: value as Record<string, unknown> };
}

function readIfPresent(path: string): string | undefined {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

function replaceFile(path: string, text: string): void {
	const staged = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(staged, text);
		renameSync(staged, path);
	} catch (error) {
		// Do not leave a stray temp file next to the user's data.
		try {
			unlinkSync(staged);
		} catch {}
		throw error;
	}
}

// ── Public operations ───────────────────────────────────────────────────────

/**
 * Read a file of the local settings store.
 *
 * @param dir - The root local data directory (`getMockDataDir(scope, { root: true })`).
 * @param file - The file to read; `settings.json` by default.
 * @returns The entries by key; empty when the file does not exist.
 * @throws {MockDataFileError} If the file exists but is not a JSON object. The file is left unchanged.
 */
export function readLocalEntries(dir: string, file = LOCAL_SETTINGS_FILE): Record<string, unknown> {
	return readJsonObject(join(dir, file))?.value ?? {};
}

/**
 * Read one entry of `settings.json` as its JSON text, for a caller that decodes it itself.
 *
 * @returns The text as it is stored, or `undefined` when there is no such entry.
 * @throws {MockDataFileError} See {@link readLocalEntries}.
 */
export function readLocalEntryJson(dir: string, key: string): string | undefined {
	const file = readJsonObject(join(dir, LOCAL_SETTINGS_FILE));
	return file && new LocalEntries(file.text).getJson(key);
}

/** The files open in one {@link updateLocalEntries} or {@link seedLocalEntries} call. */
export interface LocalSettingsUpdate {
	/**
	 * Read a file to edit it. A second call for the same file returns the same entries.
	 *
	 * @param file - `settings.json` by default.
	 * @param options.absentText - The JSON object text to start from when the file does not exist.
	 * @param options.finalNewline - Write a newline at the end of the file.
	 * @throws {MockDataFileError} If the file exists but is not a JSON object.
	 */
	open(file?: string, options?: { absentText?: string; finalNewline?: boolean }): LocalEntries;
}

/** Options of {@link updateLocalEntries}. */
export interface LocalSettingsUpdateOptions {
	/** How long to wait for another process's write, in milliseconds. For tests; 5 seconds by default. */
	lockWaitMs?: number;
}

/**
 * Edit files of the local settings store while holding its lock, so no other update runs in between.
 *
 * `edit` opens the files it needs and changes their entries. The changed files are written after it
 * returns, in the order they were opened, so when it throws, or a file it opens is not a JSON object,
 * no file changes. `edit` is synchronous. Do not start another update inside it: that one would wait
 * for the lock this one holds.
 *
 * Each file is replaced atomically, but several files are not one transaction: a process killed between
 * two of them, or an error writing the second, leaves the first one changed. Reads take no lock, so they
 * can see that state during a write. Open the file that must not be behind first.
 *
 * @param dir - The root local data directory, which must exist.
 * @throws {MockDataFileError} If a file exists but is not a JSON object.
 * @throws {MockDataLockError} If another process does not finish its write in time, or a lock file was
 *   left behind that is not provably from a process that ended.
 *
 * @example
 * ```typescript
 * await updateLocalEntries(getMockDataDir(scope, { root: true }), (files) => {
 *   files.open().set('my-app-flag', true);
 * });
 * ```
 */
export async function updateLocalEntries(
	dir: string,
	edit: (files: LocalSettingsUpdate) => void,
	options?: LocalSettingsUpdateOptions,
): Promise<void> {
	const lock = join(dir, LOCK_FILE);
	const attempts = acquireLock(lock, performance.now() + (options?.lockWaitMs ?? LOCK_WAIT_MS));
	let attempt = attempts.next();
	while (!attempt.done) {
		await setTimeout(attempt.value);
		attempt = attempts.next();
	}
	editAndRelease(dir, lock, attempt.value, edit);
}

/** Edit the files while holding `lock`, then release it. */
function editAndRelease(dir: string, lock: string, token: string, edit: (files: LocalSettingsUpdate) => void): void {
	try {
		const opened = new Map<string, { entries: LocalEntries; finalNewline: boolean }>();
		edit({
			open(file = LOCAL_SETTINGS_FILE, { absentText = '{}', finalNewline = false } = {}) {
				let doc = opened.get(file);
				if (!doc) {
					const text = readJsonObject(join(dir, file))?.text ?? absentText;
					doc = { entries: new LocalEntries(text), finalNewline };
					opened.set(file, doc);
				}
				return doc.entries;
			},
		});
		for (const [file, { entries, finalNewline }] of opened) {
			if (entries.changed) replaceFile(join(dir, file), finalNewline ? `${entries}\n` : entries.toString());
		}
	} finally {
		releaseLock(lock, token);
	}
}

/**
 * Run an update only while `settings.json` has no entry for `key`, for a block constructor that stores
 * an initial value. Takes no lock when the entry exists, which is every start after the first. While it
 * waits for the lock it blocks the event loop.
 *
 * @throws {MockDataFileError} See {@link updateLocalEntries}.
 * @throws {MockDataLockError} See {@link updateLocalEntries}.
 */
export function seedLocalEntries(dir: string, key: string, seed: (files: LocalSettingsUpdate) => void): void {
	if (Object.hasOwn(readLocalEntries(dir), key)) return;
	const lock = join(dir, LOCK_FILE);
	editAndRelease(dir, lock, acquireLockSync(lock, performance.now() + LOCK_WAIT_MS), (files) => {
		// Another process may have stored it since the read above.
		if (!files.open().has(key)) seed(files);
	});
}

// ── Lock ────────────────────────────────────────────────────────────────────
//
// A lock is a file that exists while its owner writes, and names that owner. Its rules:
//
// - Only a lock whose owner is provably dead is taken over: the owner ran on this host, in this
//   process ID namespace, and its process no longer exists. Age says nothing. An owner paused by a
//   debugger or a sleeping laptop is old and still resumes to write what it read before.
// - In doubt (an unreadable owner, another host, a process ID that is in use again), a write waits
//   until its limit and then fails, naming the file to delete.

/** The content of a lock file. Part of the on-disk protocol described at the top of this file. */
interface LockOwner {
	/** Unique to one acquisition, so that a lock is only ever removed as the one that was examined. */
	token: string;
	pid: number;
	host: string;
	/** Linux only. A container can share the host's name and still not see the host's processes. */
	pidNamespace?: string;
}

/**
 * Create the lock file `lock` owned by this process, trying until `deadline`. Yields the milliseconds to
 * wait before the next attempt, so that the caller chooses how to wait, and returns the lock's token.
 */
function* acquireLock(lock: string, deadline: number): Generator<number, string, void> {
	const owner: LockOwner = { token: randomUUID(), pid: process.pid, host: hostname(), pidNamespace: pidNamespace() };
	const record = JSON.stringify(owner);
	const staged = `${lock}.${owner.token}.tmp`;
	writeFileSync(staged, record);
	try {
		while (!createLock(lock, staged, record)) {
			const holder = readOwner(lock);
			if (holder && isDead(holder)) {
				yield* removeDeadLock(lock, holder.token, deadline);
				continue;
			}
			if (performance.now() >= deadline) throw lockError(lock, holder);
			// Random, so that waiting processes do not keep retrying at the same moment.
			yield 2 + Math.random() * 8;
		}
	} finally {
		unlinkSync(staged);
	}
	return owner.token;
}

/** {@link acquireLock}, blocking this thread while it waits. */
function acquireLockSync(lock: string, deadline: number): string {
	const attempts = acquireLock(lock, deadline);
	let attempt = attempts.next();
	while (!attempt.done) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt.value);
		attempt = attempts.next();
	}
	return attempt.value;
}

function releaseLock(lock: string, token: string): void {
	// Not ours when the user deleted it, as the error message allows, and another process took it since.
	if (readOwner(lock)?.token === token) unlinkSync(lock);
}

/**
 * Create the lock file if there is none. The link makes the file and its content appear together, so a
 * process killed at any point leaves a lock that names its owner.
 */
function createLock(lock: string, staged: string, record: string): boolean {
	try {
		linkSync(staged, lock);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
	}
	// The file system has no hard links (exFAT, some network and container mounts). Creating the file is
	// still exclusive, but a process killed before the next line leaves a lock without an owner, which
	// the user has to delete.
	let fd: number;
	try {
		fd = openSync(lock, 'wx');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	}
	try {
		writeSync(fd, record);
		return true;
	} catch (error) {
		unlinkSync(lock);
		throw error;
	} finally {
		closeSync(fd);
	}
}

/**
 * Remove the lock a dead process left. Two waiting processes can both find it dead, and the slower one
 * must not remove the lock the faster one has taken since. So the removal has a lock of its own, named
 * after the dead lock's token, and the token is checked again while holding it: the dead owner cannot
 * change the file, and every other process that would needs the same lock.
 */
function* removeDeadLock(lock: string, deadToken: string, deadline: number): Generator<number, void, void> {
	const removal = `${lock}.${deadToken}`;
	const token = yield* acquireLock(removal, deadline);
	try {
		if (readOwner(lock)?.token === deadToken) unlinkSync(lock);
	} finally {
		releaseLock(removal, token);
	}
}

/** The owner a lock file names, or `undefined` when the file is gone or does not name one. */
function readOwner(lock: string): LockOwner | undefined {
	try {
		const owner = JSON.parse(readFileSync(lock, 'utf8')) as Partial<LockOwner> | null;
		// A process ID of 0 or below addresses a group of processes. The token becomes part of a file name.
		if (typeof owner?.token !== 'string' || !/^[\w-]+$/.test(owner.token)) return undefined;
		if (!Number.isInteger(owner.pid) || Number(owner.pid) <= 0 || typeof owner.host !== 'string') return undefined;
		return owner as LockOwner;
	} catch {
		// Every failure means the same to the caller: nothing here proves that the owner is dead.
		return undefined;
	}
}

function isDead(owner: LockOwner): boolean {
	if (owner.host !== hostname() || owner.pidNamespace !== pidNamespace()) return false;
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		// EPERM is a live process of another user.
		return (error as NodeJS.ErrnoException).code === 'ESRCH';
	}
}

function pidNamespace(): string | undefined {
	try {
		return readlinkSync('/proc/self/ns/pid');
	} catch {
		return undefined;
	}
}

function lockError(lock: string, holder: LockOwner | undefined): MockDataLockError {
	const by = holder ? `process ${holder.pid} on ${holder.host}` : 'an unknown process';
	return new MockDataLockError(
		`The local settings are locked by ${by}, so nothing was written. If that process is paused or still ` +
			`working, let it finish and try again. If it has ended, delete the lock file ${lock} and try again.`,
	);
}
