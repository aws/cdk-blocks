// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BLOCKS_SANDBOX_DIR } from '../common/constants.js';
import {
	createFileExclusive,
	isPidAlive,
	parsePidRecord,
	pidCommand,
	reapDevPidfile,
	releaseDevPidfile,
} from './dev-pidfile.js';

/**
 * The lock of the steps that write shared files of a checkout while an app is
 * synthesized. For internal use only.
 *
 * A deploy synthesizes into a cloud assembly directory of its own, so the CDK
 * CLI's lock on a shared `cdk.out` no longer keeps two synths of one checkout
 * apart. But a synth, and the client generation before it, still write files
 * that every command of the checkout shares: `cdk-blocks/client.js`, the
 * frontend build output with the backend URL built in, and Hosting's `.hosting`
 * staging directory, which is replaced as a whole. Two commands that overlap
 * there (a deploy with one profile and one with another) can stage each
 * other's frontend into their own assembly.
 *
 * The lock is a file in the project's {@link BLOCKS_SANDBOX_DIR}, created
 * exclusively, with the holder's pid, its command line and the command the user
 * ran. It is held from before the client is generated until the synth has
 * exited: the assembly then holds its own copy of every asset, so the deploy of
 * that assembly runs without it. A second command stops before it generates or
 * builds anything, as the CDK CLI refused a second synth into the same
 * directory; only `sandbox:destroy` waits for the lock ({@link waitForSynthLock}).
 *
 * The file is a pidfile of the dev server's kind (see `dev-pidfile.ts`), and is
 * created, read, taken over and removed with its helpers: a lock whose process
 * is gone, or whose pid now belongs to another command line, is stale and is
 * taken over, and only the record that was inspected is ever removed.
 */

/** The lock file, relative to the project root. */
export const SYNTH_LOCK_FILE = `${BLOCKS_SANDBOX_DIR}/synth.pid`;

/** How often a claimant looks again when the lock changed hands while it was looking. */
const CLAIM_ATTEMPTS = 5;

/** How long {@link waitForSynthLock} waits for the holder, and how often it looks. */
const WAIT_MS = 3 * 60_000;
const POLL_MS = 2_000;

/** Another live command of the app holds the lock. */
export class SynthLockHeldError extends Error {
	// Private, so that Node does not print it after the message of an uncaught error.
	readonly #holder: string;
	constructor(holder: string, message: string) {
		super(message);
		this.#holder = holder;
	}
	/** The holder's command and pid, for a message. */
	get holder(): string {
		return this.#holder;
	}
}

/** A held {@link acquireSynthLock | synth lock}. */
export interface SynthLock {
	/** Remove the lock, if this process still holds it. Safe to call more than once. */
	release(): void;
}

/** Test seams for {@link acquireSynthLock}; the defaults are the real process table. */
export interface SynthLockDeps {
	isAlive?: (pid: number) => boolean;
	commandOf?: (pid: number) => string;
}

/**
 * Take the synth lock of the app at `projectRoot` for `invocation`, the command
 * the user ran (`npm run deploy`).
 *
 * The lock is also released when the process exits (a `process.exit` of a
 * signal handler, an uncaught error). A process that a signal kills outright
 * leaves the file behind with a dead pid, which the next command takes over.
 *
 * @throws {SynthLockHeldError} When another live command of this app holds the
 * lock, naming its pid and command.
 * @throws {Error} When the lock file can't be read or replaced.
 */
export function acquireSynthLock(projectRoot: string, invocation: string, deps: SynthLockDeps = {}): SynthLock {
	const isAlive = deps.isAlive ?? ((pid: number) => isPidAlive(pid));
	const commandOf = deps.commandOf ?? pidCommand;
	const path = join(projectRoot, SYNTH_LOCK_FILE);
	mkdirSync(join(projectRoot, BLOCKS_SANDBOX_DIR), { recursive: true });
	const body = JSON.stringify({
		pid: process.pid,
		ppid: process.ppid,
		// A pidfile record has a port; this one guards none.
		port: 0,
		command: commandOf(process.pid),
		token: randomUUID(),
		invocation,
	});
	for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
		if (createFileExclusive(path, body)) {
			let released = false;
			const release = (): void => {
				if (released) return;
				released = true;
				process.removeListener('exit', release);
				releaseDevPidfile(path, process.pid);
			};
			process.once('exit', release);
			return { release };
		}
		let held: string;
		try {
			held = readFileSync(path, 'utf-8');
		} catch {
			continue; // released between the create and the read
		}
		const holder = parsePidRecord(held);
		// A pid the OS has reused for another command is not the holder (see DevServerPidRecord.command).
		if (holder && isAlive(holder.pid) && (holder.command === undefined || commandOf(holder.pid) === holder.command)) {
			const holderName = `${holderInvocation(held)} (pid ${holder.pid})`;
			throw new SynthLockHeldError(
				holderName,
				`${holderName} is generating the client and synthesizing this app, and \`${invocation}\` ` +
					`would write the same files (cdk-blocks/client.js, the frontend build, .hosting). Nothing was generated or built. ` +
					`Wait for it to finish its synth, then re-run \`${invocation}\`.`,
			);
		}
		// Stale, or not a record: remove exactly what was read, never a lock taken since.
		reapDevPidfile(path, held);
	}
	throw new Error(
		`Could not take the synth lock ${SYNTH_LOCK_FILE} for \`${invocation}\`: it changed every time it was read. ` +
			`If no other command of this app is running, delete the file and re-run \`${invocation}\`.`,
	);
}

/**
 * {@link acquireSynthLock}, but while another command holds the lock, wait for
 * it for up to three minutes. `onWait` is called once, with the holder, when
 * the wait begins.
 *
 * @throws {SynthLockHeldError} When the lock is still held after that time.
 * @throws {Error} At once, when the lock file can't be read or replaced.
 */
export async function waitForSynthLock(
	projectRoot: string,
	invocation: string,
	onWait: (holder: string) => void,
	deps: SynthLockDeps & { now?: () => number; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<SynthLock> {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? delay;
	const deadline = now() + WAIT_MS;
	let waiting = false;
	while (true) {
		try {
			return acquireSynthLock(projectRoot, invocation, deps);
		} catch (e) {
			if (!(e instanceof SynthLockHeldError) || now() >= deadline) throw e;
			if (!waiting) onWait(e.holder);
			waiting = true;
		}
		await sleep(POLL_MS);
	}
}

/** How the holder of the lock body `held` was run, for the message; a generic name for a body without it. */
function holderInvocation(held: string): string {
	try {
		const parsed: unknown = JSON.parse(held);
		if (parsed && typeof parsed === 'object' && 'invocation' in parsed && typeof parsed.invocation === 'string') {
			return `\`${parsed.invocation}\``;
		}
	} catch {
		// Not JSON: the generic name.
	}
	return 'Another command';
}
