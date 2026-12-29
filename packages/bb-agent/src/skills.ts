// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Agent Skills (https://agentskills.io) support: finding and checking skill folders, choosing a
 * turn's skills, and the read-only `/skills` view the model reads them through.
 *
 * Shared by every layer: the CDK layer checks and ships the skills at synth, the mock reads them
 * from the project on every turn, and the AWS runtime reads the copy in the AgentCore code asset.
 * Nothing here is part of the public API, and no Strands value is imported at module load (see
 * `createSkillsToolkit`), so loading this module doesn't load Strands.
 */

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { LocalAgent, Plugin, Tool } from '@strands-agents/sdk';
import type { FileInfo, Sandbox } from '@strands-agents/sdk/sandbox';
import { parse as parseYaml } from 'yaml';
import { AgentErrors, blocksAgentError } from './errors.js';

/** Where the model sees the skills: `/skills/<name>/<file>`. */
export const SKILLS_MOUNT = '/skills';
/** Folder of the AgentCore code asset that holds the shipped skills, one folder per skill. */
export const SKILLS_ASSET_DIR = 'skills';
/** Tool the Strands `AgentSkills` plugin adds to load a skill's instructions. */
export const SKILLS_TOOL_NAME = 'skills';
/** Tool bb-agent adds to read a skill's files. */
export const READ_SKILL_FILE_TOOL_NAME = 'readSkillFile';
/** Tool names an agent with `skills` set reserves. */
export const RESERVED_SKILL_TOOL_NAMES: readonly string[] = [SKILLS_TOOL_NAME, READ_SKILL_FILE_TOOL_NAME];
/** Sandbox tools an agent with `skills.scripts` and no `skills.scripts.session` adds and reserves. */
export const SCRIPT_TOOL_NAMES = ['runCommand', 'readFile', 'writeFile', 'editFile'] as const;
/** Folder of a sandbox session, relative to its home directory, that activated skills are copied to. */
export const SESSION_SKILLS_DIR = 'skills';
/** Key of the Strands `AgentSkills` plugin's state in `agent.appState` (its default). */
export const SKILLS_STATE_KEY = 'agent_skills';

/** Limits a skill must stay within. Documented in the README. */
export const SKILL_LIMITS = {
	/** Files per skill, `SKILL.md` included. */
	maxFilesPerSkill: 100,
	maxSkillMdBytes: 100 * 1024,
	maxFileBytes: 5 * 1024 * 1024,
	maxSkillBytes: 20 * 1024 * 1024,
	maxAgentBytes: 50 * 1024 * 1024,
	/** From the Agent Skills specification. */
	maxNameLength: 64,
	/** From the Agent Skills specification. */
	maxDescriptionLength: 1024,
} as const;

/** Who runs skill scripts: nobody, the agent's own sandbox tools, or the app's tools. */
export type SkillScriptsMode = 'none' | 'agent' | 'app';

const READ_NOTE = `Skill files are at ${SKILLS_MOUNT}/<skill name>/. Read them with the ${READ_SKILL_FILE_TOOL_NAME} tool and pass the full path, for example ${SKILLS_MOUNT}/<skill name>/references/<file>.`;

/** The sentence the system prompt gets, so the model builds the full path for `readSkillFile`. */
export const SKILLS_PROMPT_NOTE = `\n\n${READ_NOTE} Skill scripts can't be run.`;

/**
 * The system prompt's note on skills: where to read their files and, with scripts, where to run
 * them.
 */
export function skillsPromptNote(scripts: SkillScriptsMode): string {
	if (scripts === 'none') return SKILLS_PROMPT_NOTE;
	const tools = scripts === 'agent' ? ` with the ${SCRIPT_TOOL_NAMES.join(', ')} tools` : '';
	return `\n\n${READ_NOTE} To run a skill's scripts, work in the sandbox session${tools}: an activated skill's folder is copied to ${SESSION_SKILLS_DIR}/<skill name>/ there, relative to the session's home directory where commands start, for example ${SESSION_SKILLS_DIR}/<skill name>/scripts/<file>. The copies aren't executable, so run a script with its interpreter, for example sh or python3. Files you change in the session don't change ${SKILLS_MOUNT}.`;
}

/** Description of `readSkillFile`. Replaces the Strands read tool's, which doesn't mention the prefix. */
export const READ_SKILL_FILE_DESCRIPTION =
	`Read a file of a skill you activated with the ${SKILLS_TOOL_NAME} tool. ` +
	`Pass the full path ${SKILLS_MOUNT}/<skill name>/<file>: the ${SKILLS_TOOL_NAME} tool lists a skill's files relative to its folder. ` +
	'Text returns `cat -n` style numbered lines. Images (png/jpg/jpeg/gif/webp) and documents (pdf/doc/docx/xls/xlsx) return media you can view directly.';

/** Same pattern the Strands parser and the Agent Skills specification use. */
const SKILL_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
/** `SKILL.md` is preferred over `skill.md`, as in the Strands loader. Names compare exactly. */
const SKILL_MD_NAMES = ['SKILL.md', 'skill.md'] as const;
/** Skill scripts are shipped and readable only with `skills.scripts`: without it they can't be run. */
const SCRIPTS_DIR = 'scripts';
/** Longest path echoed back in a "not found" message. */
const MAX_ECHOED_PATH_LENGTH = 300;

/**
 * A checked skill, ready to ship or to serve.
 *
 * @internal
 */
export interface ResolvedSkill {
	readonly name: string;
	readonly description: string;
	readonly instructions: string;
	readonly license?: string;
	readonly compatibility?: string;
	readonly metadata: Record<string, unknown>;
	/** Absolute path of the skill folder. */
	readonly dir: string;
	/** The folder relative to the root it was found under, `/`-separated, for messages. */
	readonly displayDir: string;
	/** Files served and shipped: path relative to the skill folder (`/`-separated) to size in bytes. */
	readonly files: ReadonlyMap<string, number>;
}

/**
 * The skills found under a root, and the files that aren't served or shipped.
 *
 * @internal
 */
export interface SkillCatalog {
	/** By name, in the order they were found. */
	readonly skills: ReadonlyMap<string, ResolvedSkill>;
	/** Paths relative to the root (`/`-separated, folders end in `/`) that are left out. */
	readonly skipped: readonly string[];
}

function skillError(message: string): Error {
	return blocksAgentError(AgentErrors.InvalidSkill, message);
}

function configError(message: string): Error {
	return blocksAgentError(AgentErrors.InvalidModelConfig, message);
}

/** `skills.source` as a list. */
export function skillSources(source: string | readonly string[]): readonly string[] {
	return typeof source === 'string' ? [source] : source;
}

/**
 * Check the shape of `AgentConfig.skills` (not the skills themselves). Throws
 * `AgentErrors.InvalidModelConfig`. TypeScript catches most of these; this catches plain-JS
 * callers and options from a later release that this one doesn't support.
 */
export function validateSkillsConfig(skills: unknown): void {
	if (skills === undefined) return;
	if (skills === null || typeof skills !== 'object' || Array.isArray(skills)) {
		throw configError(`'skills' must be an object with a 'source', got ${describeValue(skills)}.`);
	}
	const record = skills as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (key !== 'source' && key !== 'select' && key !== 'scripts') {
			throw configError(
				`'skills.${key}' is not a skills option. The options are 'source', 'select' and 'scripts'.`,
			);
		}
	}
	const { source, select, scripts } = record;
	const sources = typeof source === 'string' ? [source] : source;
	if (
		!Array.isArray(sources) ||
		sources.length === 0 ||
		sources.some((s) => typeof s !== 'string' || s.length === 0)
	) {
		throw configError(`'skills.source' must be a path or a non-empty list of paths, got ${describeValue(source)}.`);
	}
	if (select !== undefined && typeof select !== 'function') {
		throw configError(`'skills.select' must be a function, got ${describeValue(select)}.`);
	}
	if (scripts !== undefined) validateScriptsConfig(scripts);
}

const SANDBOX_METHODS = ['open', 'attach', 'isolation', 'asAgentTools'] as const;

function validateScriptsConfig(scripts: unknown): void {
	if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) {
		throw configError(`'skills.scripts' must be an object with a 'sandbox', got ${describeValue(scripts)}.`);
	}
	const record = scripts as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (key !== 'sandbox' && key !== 'session') {
			throw configError(
				`'skills.scripts.${key}' is not a scripts option. The options are 'sandbox' and 'session'.`,
			);
		}
	}
	const { sandbox, session } = record;
	const methods = sandbox !== null && typeof sandbox === 'object' ? (sandbox as Record<string, unknown>) : undefined;
	if (!methods || SANDBOX_METHODS.some((name) => typeof methods[name] !== 'function')) {
		throw configError(
			`'skills.scripts.sandbox' must be a CodeSandbox from @aws-cdk-blocks/bb-code-sandbox, with the methods ${SANDBOX_METHODS.map((m) => `'${m}'`).join(', ')}.`,
		);
	}
	if (session !== undefined && typeof session !== 'function') {
		throw configError(`'skills.scripts.session' must be a function, got ${describeValue(session)}.`);
	}
}

/** Whether skill scripts run, and whose tools run them, for a `skills` config. */
export function skillScriptsMode(skills: { scripts?: { session?: unknown } } | undefined): SkillScriptsMode {
	if (!skills?.scripts) return 'none';
	return skills.scripts.session === undefined ? 'agent' : 'app';
}

/**
 * Throw `AgentErrors.InvalidModelConfig` when a developer tool takes a name skills reserve. When
 * the agent runs scripts with its own sandbox tools (`mode` `'agent'`), their names are reserved too.
 */
export function assertNoReservedToolNames(toolNames: Iterable<string>, mode: SkillScriptsMode = 'none'): void {
	const names = [...toolNames];
	const taken = names.filter((name) => RESERVED_SKILL_TOOL_NAMES.includes(name));
	if (taken.length > 0) {
		throw configError(
			`Tool names ${taken.map((n) => `'${n}'`).join(', ')} are reserved on an agent with 'skills' set, which adds the tools '${SKILLS_TOOL_NAME}' and '${READ_SKILL_FILE_TOOL_NAME}'. Rename your tool.`,
		);
	}
	if (mode !== 'agent') return;
	const scriptTools: readonly string[] = SCRIPT_TOOL_NAMES;
	const takenByScripts = names.filter((name) => scriptTools.includes(name));
	if (takenByScripts.length > 0) {
		throw configError(
			`Tool names ${takenByScripts.map((n) => `'${n}'`).join(', ')} are reserved on an agent with 'skills.scripts' and no 'skills.scripts.session', which adds the sandbox tools ${SCRIPT_TOOL_NAMES.map((n) => `'${n}'`).join(', ')}. Rename your tool, or pass 'skills.scripts.session' to use your own sandbox tools.`,
		);
	}
}

function describeValue(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'an array';
	return typeof value;
}

/** `path` relative to `root`, `/`-separated. */
function displayPath(root: string, path: string): string {
	return relative(root, path).split(sep).join('/');
}

/** True when `child` is `parent` or inside it. Both absolute and normalized. */
function isInside(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The exact `SKILL.md` name among a folder's entries, if any. */
function findSkillMd(entryNames: readonly string[], isFile: (name: string) => boolean): string | undefined {
	return SKILL_MD_NAMES.find((name) => entryNames.includes(name) && isFile(name));
}

/**
 * Find and check the skills of `sources`, paths relative to `root`. Each source is a skill folder
 * (it holds `SKILL.md`) or a folder of skill folders. Throws `AgentErrors.InvalidSkill` naming the
 * skill and the rule it broke.
 *
 * Synchronous, because the CDK layer runs it in a construct constructor.
 */
export function loadSkillCatalog(
	sources: readonly string[],
	root: string,
	options: { includeScripts?: boolean } = {},
): SkillCatalog {
	const includeScripts = options.includeScripts === true;
	const rootDir = resolve(root);
	let rootReal: string;
	try {
		rootReal = realpathSync(rootDir);
	} catch {
		throw skillError(`The project folder '${rootDir}' can't be read.`);
	}
	const skills = new Map<string, ResolvedSkill>();
	const skipped: string[] = [];
	let agentBytes = 0;

	for (const source of sources) {
		const dir = resolve(rootDir, source);
		if (!isInside(rootDir, dir)) throw skillError(`skills.source '${source}' is outside the project.`);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(dir);
		} catch {
			throw skillError(`skills.source '${source}' does not exist.`);
		}
		if (stats.isSymbolicLink()) throw skillError(`skills.source '${source}' is a symbolic link.`);
		if (!stats.isDirectory()) throw skillError(`skills.source '${source}' is not a folder.`);
		// A symbolic link above the source could still lead out of the project.
		if (!isInside(rootReal, realpathSync(dir)))
			throw skillError(`skills.source '${source}' is outside the project.`);

		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareNames(a.name, b.name));
		const skillDirs: string[] = [];
		if (
			findSkillMd(
				entries.map((e) => e.name),
				(name) => entries.some((e) => e.name === name && e.isFile()),
			)
		) {
			skillDirs.push(dir);
		} else {
			// A folder of skill folders. Files and folders without SKILL.md are left out.
			for (const entry of entries) {
				const path = join(dir, entry.name);
				if (entry.isSymbolicLink())
					throw skillError(`skills.source '${source}' contains a symbolic link: ${entry.name}.`);
				if (entry.isDirectory() && !entry.name.startsWith('.')) {
					const childNames = readdirSync(path, { withFileTypes: true });
					if (
						findSkillMd(
							childNames.map((e) => e.name),
							(name) => childNames.some((e) => e.name === name && e.isFile()),
						)
					) {
						skillDirs.push(path);
						continue;
					}
				}
				skipped.push(displayPath(rootDir, path) + (entry.isDirectory() ? '/' : ''));
			}
		}
		if (skillDirs.length === 0) {
			throw skillError(`skills.source '${source}' holds no skill: a skill is a folder with a SKILL.md file.`);
		}

		for (const skillDir of skillDirs) {
			const skill = scanSkill(skillDir, displayPath(rootDir, skillDir) || '.', skipped, rootDir, includeScripts);
			const existing = skills.get(skill.name);
			if (existing) {
				throw skillError(
					`Skills '${existing.displayDir}' and '${skill.displayDir}' have the same name '${skill.name}'. Skill names must be unique.`,
				);
			}
			agentBytes += [...skill.files.values()].reduce((sum, size) => sum + size, 0);
			if (agentBytes > SKILL_LIMITS.maxAgentBytes) {
				throw skillError(
					`The agent's skills are larger than ${formatBytes(SKILL_LIMITS.maxAgentBytes)} together, the limit per agent.`,
				);
			}
			skills.set(skill.name, skill);
		}
	}
	return { skills, skipped };
}

/** Byte order, so the result doesn't depend on the locale. */
function compareNames(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function formatBytes(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MB` : `${bytes / 1024} KB`;
}

/** Check one skill folder and list the files it serves. */
function scanSkill(
	dir: string,
	displayDir: string,
	skipped: string[],
	rootDir: string,
	includeScripts: boolean,
): ResolvedSkill {
	const files = new Map<string, number>();
	let skillBytes = 0;
	const walk = (folder: string, relFolder: string): void => {
		const entries = readdirSync(folder, { withFileTypes: true }).sort((a, b) => compareNames(a.name, b.name));
		for (const entry of entries) {
			const rel = relFolder ? `${relFolder}/${entry.name}` : entry.name;
			const path = join(folder, entry.name);
			if (entry.isSymbolicLink())
				throw skillError(
					`Skill '${displayDir}' contains a symbolic link: ${rel}. Copy the file into the skill folder instead.`,
				);
			// Dotfiles, names the view can't address (see SkillsView), and scripts unless they can
			// run are left out.
			const hidden =
				entry.name.startsWith('.') ||
				entry.name.includes('\\') ||
				(!includeScripts && relFolder === '' && entry.name === SCRIPTS_DIR && entry.isDirectory());
			if (hidden || (!entry.isDirectory() && !entry.isFile())) {
				skipped.push(displayPath(rootDir, path) + (entry.isDirectory() ? '/' : ''));
				continue;
			}
			if (entry.isDirectory()) {
				walk(path, rel);
				continue;
			}
			const size = statSync(path).size;
			if (size > SKILL_LIMITS.maxFileBytes) {
				throw skillError(
					`Skill '${displayDir}': ${rel} is larger than ${formatBytes(SKILL_LIMITS.maxFileBytes)}, the limit per file.`,
				);
			}
			files.set(rel, size);
			skillBytes += size;
			if (files.size > SKILL_LIMITS.maxFilesPerSkill) {
				throw skillError(
					`Skill '${displayDir}' has more than ${SKILL_LIMITS.maxFilesPerSkill} files, the limit per skill.`,
				);
			}
			if (skillBytes > SKILL_LIMITS.maxSkillBytes) {
				throw skillError(
					`Skill '${displayDir}' is larger than ${formatBytes(SKILL_LIMITS.maxSkillBytes)}, the limit per skill.`,
				);
			}
		}
	};
	walk(dir, '');

	const skillMd = SKILL_MD_NAMES.find((name) => files.has(name));
	if (!skillMd) throw skillError(`Skill '${displayDir}' has no SKILL.md file.`);
	if ((files.get(skillMd) ?? 0) > SKILL_LIMITS.maxSkillMdBytes) {
		throw skillError(
			`Skill '${displayDir}': ${skillMd} is larger than ${formatBytes(SKILL_LIMITS.maxSkillMdBytes)}, the limit for SKILL.md.`,
		);
	}
	const folderName = dir.split(sep).pop() ?? '';
	const parsed = parseSkillMd(readFileSync(join(dir, skillMd), 'utf-8'), folderName, displayDir);
	return { ...parsed, dir, displayDir, files };
}

/** What `SKILL.md` declares. */
export interface ParsedSkillMd {
	readonly name: string;
	readonly description: string;
	readonly instructions: string;
	readonly license?: string;
	readonly compatibility?: string;
	readonly metadata: Record<string, unknown>;
}

/**
 * Parse `SKILL.md` as the Strands parser does in strict mode (`Skill.fromContent` with
 * `strict: true`), plus the description length. Strands loads asynchronously and the CDK layer
 * checks skills in a constructor, so bb-agent parses the frontmatter with the same YAML library
 * and rules, and builds the Strands `Skill` from the result at run time.
 *
 * @param folderName - the skill folder's name, which `name` must match exactly
 * @param displayDir - the folder as shown in error messages
 */
export function parseSkillMd(content: string, folderName: string, displayDir: string): ParsedSkillMd {
	const fail = (rule: string): Error => skillError(`Skill '${displayDir}': ${rule}`);
	const stripped = content.trim();
	if (!stripped.startsWith('---')) throw fail('SKILL.md must start with a --- frontmatter line.');
	const closing = stripped.substring(3).match(/\n^---\s*$/m);
	if (closing?.index === undefined) throw fail('SKILL.md frontmatter has no closing --- line.');
	const frontmatterText = stripped.substring(3, closing.index + 3).trim();
	const body = stripped.substring(closing.index + 3 + closing[0].length).trim();

	let parsed: unknown;
	try {
		parsed = parseYaml(frontmatterText);
	} catch {
		// Like Strands: published skills often leave colons in values unquoted.
		try {
			parsed = parseYaml(quoteColonValues(frontmatterText));
		} catch (err) {
			throw fail(`SKILL.md frontmatter is not valid YAML: ${(err as Error).message.split('\n')[0]}`);
		}
	}
	const frontmatter =
		parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};

	const name = frontmatter.name;
	if (typeof name !== 'string' || name.length === 0) throw fail("SKILL.md frontmatter has no 'name'.");
	const description = frontmatter.description;
	if (typeof description !== 'string' || description.length === 0)
		throw fail("SKILL.md frontmatter has no 'description'.");
	if (name.length > SKILL_LIMITS.maxNameLength)
		throw fail(`the name '${name}' is longer than ${SKILL_LIMITS.maxNameLength} characters.`);
	if (!SKILL_NAME_PATTERN.test(name) || name.includes('--')) {
		throw fail(
			`the name '${name}' must use lowercase letters, digits and single hyphens, and not start or end with a hyphen.`,
		);
	}
	if (name !== folderName) throw fail(`the name '${name}' must match the folder name '${folderName}'.`);
	if (description.length > SKILL_LIMITS.maxDescriptionLength) {
		throw fail(`the description is longer than ${SKILL_LIMITS.maxDescriptionLength} characters.`);
	}

	const metadataRaw = frontmatter.metadata;
	const metadata: Record<string, unknown> = {};
	if (metadataRaw !== null && typeof metadataRaw === 'object' && !Array.isArray(metadataRaw)) {
		for (const [key, value] of Object.entries(metadataRaw)) metadata[key] = value;
	}
	return {
		name,
		description,
		instructions: body,
		metadata,
		...(frontmatter.license != null && { license: String(frontmatter.license) }),
		...(frontmatter.compatibility != null && { compatibility: String(frontmatter.compatibility) }),
	};
}

/** The Strands fallback for unquoted colons in values (`fixYamlColons`). */
function quoteColonValues(yamlText: string): string {
	return yamlText
		.split('\n')
		.map((line) => {
			const match = line.match(/^(\s*\w[\w-]*):\s+(.+)$/);
			if (match) {
				const [, key, value] = match;
				if (value?.includes(':') && !value.startsWith('"') && !value.startsWith("'")) {
					return `${key}: "${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
				}
			}
			return line;
		})
		.join('\n');
}

/**
 * The skills a turn may use: every skill, or the ones `select` names. Throws
 * `AgentErrors.InvalidSkill` for a name that isn't one of the agent's skills.
 */
export function selectSkills<TContext>(
	catalog: SkillCatalog,
	select: ((context: TContext) => readonly string[]) | undefined,
	context: TContext,
): ResolvedSkill[] {
	if (!select) return [...catalog.skills.values()];
	const names: unknown = select(context);
	if (!Array.isArray(names))
		throw skillError(`skills.select must return an array of skill names, got ${describeValue(names)}.`);
	const selected: ResolvedSkill[] = [];
	for (const name of new Set<unknown>(names)) {
		const skill = typeof name === 'string' ? catalog.skills.get(name) : undefined;
		if (!skill) {
			const shown =
				typeof name === 'string' ? `'${name.slice(0, SKILL_LIMITS.maxNameLength + 1)}'` : describeValue(name);
			throw skillError(`skills.select returned ${shown}, which is not one of this agent's skills.`);
		}
		selected.push(skill);
	}
	return selected;
}

/** The sandbox error codes the Strands tools recognize, so a refused path reads as absent. */
class SkillPathError extends Error {
	constructor(
		message: string,
		readonly code: 'ENOENT' | 'EISDIR',
	) {
		super(message);
		this.name = 'SkillPathError';
	}
}

function notFound(path: unknown): SkillPathError {
	const shown = typeof path === 'string' ? path.slice(0, MAX_ECHOED_PATH_LENGTH) : '';
	return new SkillPathError(`File not found: ${shown}`, 'ENOENT');
}

/**
 * The read-only `/skills/<name>/...` tree the model reads skills through.
 *
 * It serves only the files the skill check listed for the turn's skills, so dotfiles, `scripts/`
 * (unless scripts can run) and anything outside a skill folder don't exist in it. A path is refused before the filesystem
 * is touched when it isn't under `/skills`, or has an empty, `.` or `..` segment, a backslash or
 * a NUL byte, and names compare exactly, also on a case-insensitive filesystem. Every refused
 * path reads as "not found", so the model learns nothing about the host.
 */
export class SkillsView {
	private readonly skills: ReadonlyMap<string, ResolvedSkill>;

	constructor(skills: readonly ResolvedSkill[]) {
		this.skills = new Map(skills.map((skill) => [skill.name, skill]));
	}

	/** The skill and the path in it (`''` for its folder), `'root'` for `/skills`, or undefined. */
	private locate(path: unknown): { skill: ResolvedSkill; rel: string } | 'root' | undefined {
		if (typeof path !== 'string' || path.includes('\0') || path.includes('\\')) return undefined;
		const trimmed = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
		if (trimmed === SKILLS_MOUNT) return 'root';
		if (!trimmed.startsWith(`${SKILLS_MOUNT}/`)) return undefined;
		const segments = trimmed.slice(SKILLS_MOUNT.length + 1).split('/');
		if (segments.some((s) => s === '' || s === '.' || s === '..')) return undefined;
		const skill = this.skills.get(segments[0] ?? '');
		if (!skill) return undefined;
		return { skill, rel: segments.slice(1).join('/') };
	}

	/** Entries of a folder of the view. Throws a "not found" error for anything else. */
	listFiles(path: string): FileInfo[] {
		const location = this.locate(path);
		if (location === undefined) throw notFound(path);
		if (location === 'root')
			return [...this.skills.keys()].sort(compareNames).map((name) => ({ name, isDir: true }));
		const prefix = location.rel ? `${location.rel}/` : '';
		const entries = new Map<string, FileInfo>();
		for (const [file, size] of location.skill.files) {
			if (!file.startsWith(prefix)) continue;
			const rest = file.slice(prefix.length);
			const slash = rest.indexOf('/');
			if (slash === -1) entries.set(rest, { name: rest, isDir: false, size });
			else entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), isDir: true });
		}
		if (entries.size === 0) throw notFound(path);
		return [...entries.values()].sort((a, b) => compareNames(a.name, b.name));
	}

	/** A file of the view. Throws a "not found" error for anything else. */
	async readFile(path: string): Promise<Uint8Array> {
		const location = this.locate(path);
		if (location === undefined) throw notFound(path);
		if (location === 'root' || location.rel === '' || !location.skill.files.has(location.rel)) {
			const isFolder =
				location === 'root' ||
				location.rel === '' ||
				[...location.skill.files.keys()].some((f) => f.startsWith(`${location.rel}/`));
			if (isFolder) throw new SkillPathError(`${path} is a folder. Pass the path of a file in it.`, 'EISDIR');
			throw notFound(path);
		}
		const { skill, rel } = location;
		const file = join(skill.dir, ...rel.split('/'));
		try {
			// The files were checked when the turn started, but locally they can change during it:
			// read only a regular file that is still inside the skill folder, within the size limit.
			const stats = await lstat(file);
			if (!stats.isFile() || stats.size > SKILL_LIMITS.maxFileBytes) throw notFound(path);
			if (realpathSync(file) !== join(realpathSync(skill.dir), ...rel.split('/'))) throw notFound(path);
			return new Uint8Array(await readFile(file));
		} catch {
			throw notFound(path);
		}
	}
}

/** The pieces a turn's Strands agent gets for its skills. */
export interface SkillsToolkit {
	/** The Strands `AgentSkills` plugin: lists the skills in the system prompt and adds the `skills` tool. */
	readonly plugin: Plugin & { getActivatedSkills(agent: LocalAgent): readonly string[] };
	/** `readSkillFile`, bound to {@link sandbox}. */
	readonly readTool: Tool;
	/** The read-only view, as the agent's sandbox, which the plugin lists a skill's files through. */
	readonly sandbox: Sandbox;
}

type SandboxModule = typeof import('@strands-agents/sdk/sandbox');
let sandboxClassPromise: Promise<new (view: SkillsView) => Sandbox> | undefined;

/** Defines the Sandbox subclass once Strands is loaded (see agent.ts loadStrands, issue #153). */
function loadSkillsSandboxClass(): Promise<new (view: SkillsView) => Sandbox> {
	sandboxClassPromise ??= import('@strands-agents/sdk/sandbox')
		.then(({ Sandbox: SandboxBase }: SandboxModule) => {
			const readOnly = (): Error =>
				new Error(`The skills folder ${SKILLS_MOUNT} is read-only, and commands can't run in it.`);
			const refusedStream = (): AsyncIterable<never> => ({
				[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(readOnly()) }),
			});
			/** {@link SkillsView} as a Strands sandbox: it reads and lists, and refuses the rest. */
			class SkillsSandbox extends SandboxBase {
				constructor(private readonly view: SkillsView) {
					super();
				}
				override executeStreaming(): AsyncIterable<never> {
					return refusedStream();
				}
				override executeCodeStreaming(): AsyncIterable<never> {
					return refusedStream();
				}
				override readFile(path: string): Promise<Uint8Array> {
					return this.view.readFile(path);
				}
				override async writeFile(): Promise<void> {
					throw readOnly();
				}
				override async removeFile(): Promise<void> {
					throw readOnly();
				}
				override async listFiles(path: string): Promise<FileInfo[]> {
					return this.view.listFiles(path);
				}
			}
			return SkillsSandbox;
		})
		.catch((err: unknown) => {
			sandboxClassPromise = undefined;
			return Promise.reject(err);
		});
	return sandboxClassPromise;
}

/**
 * Build the plugin, the `readSkillFile` tool and the sandbox for a turn's skills. Strands values
 * are imported here, at the first turn of an agent with skills, not at module load.
 */
export async function createSkillsToolkit(selected: readonly ResolvedSkill[]): Promise<SkillsToolkit> {
	const [SkillsSandbox, { AgentSkills, Skill }, { makeRead }] = await Promise.all([
		loadSkillsSandboxClass(),
		import('@strands-agents/sdk/vended-plugins/skills'),
		import('@strands-agents/sdk/vended-tools/read'),
	]);
	const sandbox = new SkillsSandbox(new SkillsView(selected));
	const skills = selected.map(
		(skill) =>
			// `allowedTools` is left out: the plugin prints it, and it names tools such as Bash
			// that this agent doesn't have.
			new Skill({
				name: skill.name,
				description: skill.description,
				instructions: skill.instructions,
				path: `${SKILLS_MOUNT}/${skill.name}`,
				metadata: skill.metadata,
				license: skill.license,
				compatibility: skill.compatibility,
			}),
	);
	const plugin = new AgentSkills({
		skills,
		strict: true,
		stateKey: SKILLS_STATE_KEY,
		maxResourceFiles: SKILL_LIMITS.maxFilesPerSkill,
	});
	const readTool = makeRead(sandbox, { name: READ_SKILL_FILE_TOOL_NAME, description: READ_SKILL_FILE_DESCRIPTION });
	return { plugin, readTool, sandbox };
}

/** The part of a Strands agent {@link prepareSkillsPrompt} touches. */
interface PromptTarget {
	systemPrompt?: unknown;
	readonly appState: { get(key: string): unknown; set(key: string, value: unknown): void };
}

/**
 * Run before the `AgentSkills` plugin's own `BeforeInvocationEvent` hook, after the session
 * restored the agent's state.
 *
 * - The plugin removes the skills list it added last time by matching the text it saved in
 *   `appState`. When the restored system prompt doesn't hold that text (the snapshot came from an
 *   older release, or the prompt changed), the plugin logs a warning and appends a new list. The
 *   saved text is dropped instead, so the plugin appends without a warning.
 * - A system prompt restored from a conversation that started before the agent had skills, or
 *   before its skills could run scripts, lacks `note` (see {@link skillsPromptNote}), so it is added,
 *   replacing the note for another scripts setting when the prompt has one.
 */
export function prepareSkillsPrompt(agent: PromptTarget, note: string = SKILLS_PROMPT_NOTE): void {
	if (typeof agent.systemPrompt !== 'string') return;
	const state = agent.appState.get(SKILLS_STATE_KEY);
	if (state !== null && typeof state === 'object' && !Array.isArray(state)) {
		const { lastInjectedXml, ...rest } = state as Record<string, unknown>;
		if (typeof lastInjectedXml === 'string' && !agent.systemPrompt.includes(lastInjectedXml)) {
			agent.appState.set(SKILLS_STATE_KEY, rest);
		}
	}
	if (agent.systemPrompt.includes(note.trim())) return;
	// A note for another scripts setting (the config changed since the conversation started) would
	// contradict this one, so it is replaced rather than kept.
	for (const mode of ['none', 'agent', 'app'] as const) {
		const other = skillsPromptNote(mode);
		if (other !== note && agent.systemPrompt.includes(other)) {
			agent.systemPrompt = agent.systemPrompt.replace(other, note);
			return;
		}
	}
	agent.systemPrompt += note;
}
