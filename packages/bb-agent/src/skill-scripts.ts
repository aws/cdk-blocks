// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * @internal Skill scripts in sandbox sessions (`SkillsConfig.scripts`): the local isolation check,
 * the agent-owned session, and copying activated skills into a session.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentErrors, blocksAgentError } from './errors.js';
import type { ResolvedSkill } from './skills.js';
import { SESSION_SKILLS_DIR } from './skills.js';
import type { SkillScriptsSandbox, SkillScriptsSession } from './types.js';

/** `appState` key holding the session skills were copied into, and which ones. */
export const SKILL_SCRIPTS_STATE_KEY = 'agent_skill_scripts';

/** Set to `1` to run skill scripts in local dev where the sandbox can't isolate commands. */
export const ALLOW_UNSANDBOXED_ENV = 'BLOCKS_ALLOW_UNSANDBOXED_SKILL_SCRIPTS';

interface ScriptsState {
	/** The session the skills in {@link copied} are in. */
	sessionId?: string;
	/** Names of the skills copied into that session. */
	copied: string[];
}

/** The part of a Strands agent's `appState` this module uses. */
export interface ScriptsStateStore {
	get(key: string): unknown;
	set(key: string, value: unknown): void;
}

function readState(store: ScriptsStateStore): ScriptsState {
	const raw = store.get(SKILL_SCRIPTS_STATE_KEY);
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { copied: [] };
	const { sessionId, copied } = raw as Record<string, unknown>;
	return {
		...(typeof sessionId === 'string' && { sessionId }),
		copied: Array.isArray(copied) ? copied.filter((n): n is string => typeof n === 'string') : [],
	};
}

/**
 * Refuse to run skill scripts where the sandbox runs commands without isolation (local dev
 * without `@anthropic-ai/sandbox-runtime`), unless {@link ALLOW_UNSANDBOXED_ENV} is `1`.
 *
 * @throws AgentErrors.InvalidUsage when the sandbox doesn't isolate commands.
 */
export async function assertScriptsIsolated(sandbox: SkillScriptsSandbox): Promise<void> {
	if (process.env[ALLOW_UNSANDBOXED_ENV] === '1') return;
	const isolation = await sandbox.isolation();
	if (isolation.isolated) return;
	throw blocksAgentError(
		AgentErrors.InvalidUsage,
		`Skill scripts would run on this machine without isolation (${isolation.reason}). Set ${ALLOW_UNSANDBOXED_ENV}=1 to run them anyway, with your files, credentials and network.`,
	);
}

/** What a turn's {@link SkillScriptsTurn} needs. */
export interface SkillScriptsTurnOptions {
	readonly sandbox: SkillScriptsSandbox;
	/** The turn's selected skills, by name. */
	readonly skills: ReadonlyMap<string, ResolvedSkill>;
	/** The skills the model activated so far, from the skills plugin. */
	readonly activated: () => readonly string[];
	/** The Strands agent's `appState`, read when a session is first used. */
	readonly state: () => ScriptsStateStore;
}

/**
 * One turn's use of sandbox sessions for skill scripts. Calls of a parallel tool batch can run at
 * the same time, so the agent-owned session is opened once and copies run one after another.
 */
export class SkillScriptsTurn {
	readonly #options: SkillScriptsTurnOptions;
	#session?: Promise<SkillScriptsSession>;
	/** A session this turn opened, for {@link close}. */
	#opened?: SkillScriptsSession;
	#copies: Promise<void> = Promise.resolve();

	constructor(options: SkillScriptsTurnOptions) {
		this.#options = options;
	}

	/**
	 * The agent-owned session, with the activated skills copied in: the one saved with the
	 * conversation, or a new one when there is none or it has ended.
	 *
	 * @returns the session id, for the sandbox tools to attach to.
	 */
	async ownSessionId(): Promise<string> {
		const session = await this.#ownSession();
		await this.#copy(session);
		return session.id;
	}

	/**
	 * Copy the activated skills into the app's session.
	 *
	 * @throws AgentErrors.InvalidUsage when the session doesn't exist, was closed or has expired.
	 */
	async copyInto(sessionId: string): Promise<void> {
		const session = await this.#options.sandbox.attach(sessionId);
		if (!session) {
			throw blocksAgentError(
				AgentErrors.InvalidUsage,
				`skills.scripts.session returned the sandbox session '${sessionId}', which doesn't exist, was closed, or has expired.`,
			);
		}
		await this.#copy(session);
	}

	/** Close the session this turn opened, if any. */
	async close(): Promise<void> {
		const opened = this.#opened;
		this.#opened = undefined;
		await opened?.close();
	}

	#ownSession(): Promise<SkillScriptsSession> {
		this.#session ??= (async () => {
			const { sandbox, state } = this.#options;
			const saved = readState(state()).sessionId;
			const attached = saved ? await sandbox.attach(saved) : null;
			if (attached) return attached;
			const opened = await sandbox.open();
			this.#opened = opened;
			state().set(SKILL_SCRIPTS_STATE_KEY, { sessionId: opened.id, copied: [] } satisfies ScriptsState);
			return opened;
		})().catch((err: unknown) => {
			// A failed open is retried by the next tool call rather than failing every later call.
			this.#session = undefined;
			throw err;
		});
		return this.#session;
	}

	#copy(session: SkillScriptsSession): Promise<void> {
		const run = this.#copies.then(() => this.#copyNow(session));
		// The chain survives a failed copy; the caller still sees the failure.
		this.#copies = run.catch(() => undefined);
		return run;
	}

	async #copyNow(session: SkillScriptsSession): Promise<void> {
		const { skills, activated, state } = this.#options;
		const saved = readState(state());
		// Copies made into another session don't count for this one.
		const copied = saved.sessionId === session.id ? saved.copied : [];
		for (const name of activated()) {
			const skill = skills.get(name);
			if (!skill || copied.includes(name)) continue;
			const files = await Promise.all(
				[...skill.files.keys()].map(async (rel) => ({
					path: `${SESSION_SKILLS_DIR}/${name}/${rel}`,
					content: new Uint8Array(await readFile(join(skill.dir, rel))),
				})),
			);
			if (files.length > 0) await session.writeFiles(files);
			copied.push(name);
			state().set(SKILL_SCRIPTS_STATE_KEY, { sessionId: session.id, copied: [...copied] } satisfies ScriptsState);
		}
	}
}
