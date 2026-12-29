// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Agent Skills: finding and checking skill folders, choosing a turn's skills, the read-only
 * `/skills` view, and copying the skills into the AgentCore asset.
 */

import assert from 'node:assert';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, describe, type TestContext, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { isBlocksError, Scope } from '@aws-cdk-blocks/core';
import type {
	ModelStreamEvent,
	Message as StrandsMessage,
	StreamOptions as StrandsStreamOptions,
} from '@strands-agents/sdk';
import { z } from 'zod';
import { agentCoreAssetDir } from './agent.aws.js';
import { copySkillsIntoAsset } from './agentcore-runtime.cdk.js';
import { AgentErrors } from './errors.js';
import { Agent } from './index.mock.js';
import { CannedProvider } from './providers/canned.js';
import { ALLOW_UNSANDBOXED_ENV } from './skill-scripts.js';
import {
	assertNoReservedToolNames,
	createSkillsToolkit,
	loadSkillCatalog,
	parseSkillMd,
	prepareSkillsPrompt,
	READ_SKILL_FILE_TOOL_NAME,
	SKILL_LIMITS,
	SKILLS_PROMPT_NOTE,
	SKILLS_STATE_KEY,
	SkillsView,
	selectSkills,
	skillSources,
	skillsPromptNote,
	validateSkillsConfig,
} from './skills.js';
import type { SkillScriptsSandbox, SkillScriptsTool } from './types.js';

const roots: string[] = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A temporary project folder with the given files (path relative to the root to content). */
function project(files: Record<string, string | Buffer>): string {
	const root = mkdtempSync(join(tmpdir(), 'bb-agent-skills-'));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
	return root;
}

/** A temporary project folder inside the working folder, as `skills.source` is relative to it. Returns the relative path. */
function localSkills(files: Record<string, string>): string {
	const root = mkdtempSync(join(process.cwd(), '.skills-test-'));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		const full = join(root, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
	return relative(process.cwd(), root);
}

function skillMd(name: string, description = `Use ${name}.`, body = `# ${name}\n\nDo the ${name} thing.`): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

function invalidSkill(pattern: RegExp): (err: unknown) => boolean {
	return (err) => isBlocksError(err, AgentErrors.InvalidSkill) && pattern.test((err as Error).message);
}

function invalidConfig(pattern: RegExp): (err: unknown) => boolean {
	return (err) => isBlocksError(err, AgentErrors.InvalidModelConfig) && pattern.test((err as Error).message);
}

describe('parseSkillMd', () => {
	test('reads the frontmatter and the body', () => {
		const parsed = parseSkillMd(
			'---\nname: pdf\ndescription: Fill PDF forms.\nlicense: Apache-2.0\ncompatibility: any\nmetadata:\n  author: me\n---\n\n# PDF\n\nSteps.\n',
			'pdf',
			'skills/pdf',
		);
		assert.strictEqual(parsed.name, 'pdf');
		assert.strictEqual(parsed.description, 'Fill PDF forms.');
		assert.strictEqual(parsed.instructions, '# PDF\n\nSteps.');
		assert.strictEqual(parsed.license, 'Apache-2.0');
		assert.strictEqual(parsed.compatibility, 'any');
		assert.deepStrictEqual(parsed.metadata, { author: 'me' });
	});

	test('accepts an unquoted colon in a value, as Strands does', () => {
		const parsed = parseSkillMd(
			'---\nname: pdf\ndescription: Use when: the user has a PDF\n---\nBody',
			'pdf',
			'pdf',
		);
		assert.strictEqual(parsed.description, 'Use when: the user has a PDF');
	});

	test('refuses a SKILL.md without frontmatter', () => {
		assert.throws(() => parseSkillMd('# PDF', 'pdf', 'pdf'), invalidSkill(/must start with a ---/));
		assert.throws(() => parseSkillMd('---\nname: pdf\n', 'pdf', 'pdf'), invalidSkill(/no closing ---/));
	});

	test('refuses a missing name or description', () => {
		assert.throws(() => parseSkillMd('---\ndescription: d\n---\n', 'pdf', 'pdf'), invalidSkill(/no 'name'/));
		assert.throws(() => parseSkillMd('---\nname: pdf\n---\n', 'pdf', 'pdf'), invalidSkill(/no 'description'/));
	});

	test('refuses a bad name', () => {
		for (const name of ['PDF', '-pdf', 'pdf-', 'p--df', 'p_df']) {
			assert.throws(() => parseSkillMd(skillMd(name), name, name), invalidSkill(/lowercase letters/), name);
		}
		const long = 'a'.repeat(SKILL_LIMITS.maxNameLength + 1);
		assert.throws(() => parseSkillMd(skillMd(long), long, long), invalidSkill(/longer than 64/));
	});

	test('refuses a name that differs from the folder name', () => {
		assert.throws(
			() => parseSkillMd(skillMd('pdf'), 'pdf-forms', 'skills/pdf-forms'),
			invalidSkill(/must match the folder name 'pdf-forms'/),
		);
	});

	test('refuses a description over the limit', () => {
		const description = 'd'.repeat(SKILL_LIMITS.maxDescriptionLength + 1);
		assert.throws(
			() => parseSkillMd(skillMd('pdf', description), 'pdf', 'pdf'),
			invalidSkill(/description is longer/),
		);
	});
});

describe('loadSkillCatalog', () => {
	test('loads a folder of skills and lists their files', () => {
		const root = project({
			'skills/pdf/SKILL.md': skillMd('pdf'),
			'skills/pdf/references/forms.md': 'forms',
			'skills/pdf/scripts/fill.py': 'print()',
			'skills/pdf/.env': 'SECRET=1',
			'skills/csv/SKILL.md': skillMd('csv'),
			'skills/README.md': 'not a skill',
			'skills/notes/todo.md': 'not a skill',
		});
		const catalog = loadSkillCatalog(['skills'], root);
		assert.deepStrictEqual([...catalog.skills.keys()], ['csv', 'pdf']);
		const pdf = catalog.skills.get('pdf');
		assert.ok(pdf);
		assert.deepStrictEqual([...pdf.files.keys()], ['SKILL.md', 'references/forms.md']);
		assert.strictEqual(pdf.displayDir, 'skills/pdf');
		assert.deepStrictEqual(catalog.skipped, [
			'skills/README.md',
			'skills/notes/',
			'skills/pdf/.env',
			'skills/pdf/scripts/',
		]);
	});

	test('loads a single skill folder', () => {
		const root = project({ 'pdf/SKILL.md': skillMd('pdf'), 'pdf/a.md': 'a' });
		const catalog = loadSkillCatalog(['pdf'], root);
		assert.deepStrictEqual([...catalog.skills.keys()], ['pdf']);
		assert.deepStrictEqual(catalog.skipped, []);
	});

	test('keeps a scripts folder below the top level', () => {
		const root = project({ 'pdf/SKILL.md': skillMd('pdf'), 'pdf/references/scripts/a.md': 'a' });
		const pdf = loadSkillCatalog(['pdf'], root).skills.get('pdf');
		assert.ok(pdf?.files.has('references/scripts/a.md'));
	});

	test('accepts a lowercase skill.md', () => {
		const root = project({ 'pdf/skill.md': skillMd('pdf') });
		assert.ok(loadSkillCatalog(['pdf'], root).skills.has('pdf'));
	});

	test('refuses a source that is missing, a file, empty, or outside the project', () => {
		const root = project({ 'file.md': 'x', 'empty/README.md': 'x' });
		assert.throws(() => loadSkillCatalog(['missing'], root), invalidSkill(/does not exist/));
		assert.throws(() => loadSkillCatalog(['file.md'], root), invalidSkill(/is not a folder/));
		assert.throws(() => loadSkillCatalog(['empty'], root), invalidSkill(/holds no skill/));
		assert.throws(() => loadSkillCatalog(['..'], root), invalidSkill(/outside the project/));
		assert.throws(() => loadSkillCatalog(['/etc'], root), invalidSkill(/outside the project/));
	});

	test('refuses symbolic links', () => {
		const outside = project({ 'secret.txt': 'secret', 'other/SKILL.md': skillMd('other') });
		const root = project({ 'skills/pdf/SKILL.md': skillMd('pdf') });
		symlinkSync(join(outside, 'secret.txt'), join(root, 'skills/pdf/secret.txt'));
		assert.throws(() => loadSkillCatalog(['skills'], root), invalidSkill(/symbolic link: secret\.txt/));

		const root2 = project({ 'skills/pdf/SKILL.md': skillMd('pdf') });
		symlinkSync(join(outside, 'other'), join(root2, 'skills/other'));
		assert.throws(() => loadSkillCatalog(['skills'], root2), invalidSkill(/symbolic link: other/));

		const root3 = project({});
		symlinkSync(join(outside, 'other'), join(root3, 'linked'));
		assert.throws(() => loadSkillCatalog(['linked'], root3), invalidSkill(/is a symbolic link/));
	});

	test('refuses a source under a symbolic link that leads out of the project', () => {
		const outside = project({ 'pdf/SKILL.md': skillMd('pdf') });
		const root = project({});
		symlinkSync(outside, join(root, 'vendor'));
		assert.throws(() => loadSkillCatalog(['vendor/pdf'], root), invalidSkill(/outside the project/));
	});

	test('refuses two skills with the same name', () => {
		const root = project({ 'a/pdf/SKILL.md': skillMd('pdf'), 'b/pdf/SKILL.md': skillMd('pdf') });
		assert.throws(
			() => loadSkillCatalog(['a', 'b'], root),
			invalidSkill(/'a\/pdf' and 'b\/pdf' have the same name 'pdf'/),
		);
	});

	test('refuses a skill over the file count', () => {
		const files: Record<string, string> = { 'pdf/SKILL.md': skillMd('pdf') };
		for (let i = 0; i < SKILL_LIMITS.maxFilesPerSkill - 1; i++) files[`pdf/f${i}.md`] = 'x';
		const atLimit = project(files);
		assert.strictEqual(
			loadSkillCatalog(['pdf'], atLimit).skills.get('pdf')?.files.size,
			SKILL_LIMITS.maxFilesPerSkill,
		);
		const overLimit = project({ ...files, 'pdf/extra.md': 'x' });
		assert.throws(() => loadSkillCatalog(['pdf'], overLimit), invalidSkill(/more than 100 files/));
	});

	test('refuses a file over the size limit', () => {
		const root = project({
			'pdf/SKILL.md': skillMd('pdf'),
			'pdf/big.bin': Buffer.alloc(SKILL_LIMITS.maxFileBytes + 1),
		});
		assert.throws(() => loadSkillCatalog(['pdf'], root), invalidSkill(/big\.bin is larger than 5 MB/));
	});

	test('refuses a SKILL.md over its size limit', () => {
		const root = project({ 'pdf/SKILL.md': skillMd('pdf', 'd', 'x'.repeat(SKILL_LIMITS.maxSkillMdBytes)) });
		assert.throws(() => loadSkillCatalog(['pdf'], root), invalidSkill(/SKILL\.md is larger than 100 KB/));
	});

	test('refuses a skill over the size limit', () => {
		const files: Record<string, string | Buffer> = { 'pdf/SKILL.md': skillMd('pdf') };
		for (let i = 0; i < 5; i++) files[`pdf/f${i}.bin`] = Buffer.alloc(SKILL_LIMITS.maxFileBytes);
		assert.throws(() => loadSkillCatalog(['pdf'], project(files)), invalidSkill(/'pdf' is larger than 20 MB/));
	});

	test('refuses skills over the agent size limit', () => {
		const files: Record<string, string | Buffer> = {};
		// Four skills of 15 MB each: each is within the per-skill limit, together they aren't.
		for (const name of ['a', 'b', 'c', 'd']) {
			files[`skills/${name}/SKILL.md`] = skillMd(name);
			for (let i = 0; i < 3; i++) files[`skills/${name}/f${i}.bin`] = Buffer.alloc(SKILL_LIMITS.maxFileBytes);
		}
		assert.throws(() => loadSkillCatalog(['skills'], project(files)), invalidSkill(/larger than 50 MB together/));
	});
});

describe('selectSkills', () => {
	const root = project({ 'skills/pdf/SKILL.md': skillMd('pdf'), 'skills/csv/SKILL.md': skillMd('csv') });
	const catalog = loadSkillCatalog(['skills'], root);

	test('returns every skill without select', () => {
		assert.deepStrictEqual(
			selectSkills(catalog, undefined, {}).map((s) => s.name),
			['csv', 'pdf'],
		);
	});

	test('returns the named skills, once each', () => {
		const names = selectSkills(catalog, (ctx: { tier: string }) => (ctx.tier === 'pro' ? ['pdf', 'pdf'] : []), {
			tier: 'pro',
		});
		assert.deepStrictEqual(
			names.map((s) => s.name),
			['pdf'],
		);
		assert.deepStrictEqual(
			selectSkills(catalog, () => [], {}),
			[],
		);
	});

	test('refuses an unknown name or a result that is not an array', () => {
		assert.throws(() => selectSkills(catalog, () => ['nope'], {}), invalidSkill(/returned 'nope'/));
		assert.throws(
			() => selectSkills(catalog, () => 'pdf' as unknown as string[], {}),
			invalidSkill(/must return an array/),
		);
	});
});

describe('validateSkillsConfig', () => {
	test('accepts a path, a list, and select', () => {
		validateSkillsConfig(undefined);
		validateSkillsConfig({ source: 'skills' });
		validateSkillsConfig({ source: ['a', 'b'], select: () => [] });
		assert.deepStrictEqual(skillSources('skills'), ['skills']);
		assert.deepStrictEqual(skillSources(['a', 'b']), ['a', 'b']);
	});

	test('refuses a bad shape', () => {
		assert.throws(() => validateSkillsConfig(null), invalidConfig(/must be an object/));
		assert.throws(() => validateSkillsConfig('skills'), invalidConfig(/must be an object/));
		assert.throws(() => validateSkillsConfig({}), invalidConfig(/'skills\.source'/));
		assert.throws(() => validateSkillsConfig({ source: [] }), invalidConfig(/'skills\.source'/));
		assert.throws(() => validateSkillsConfig({ source: [''] }), invalidConfig(/'skills\.source'/));
		assert.throws(
			() => validateSkillsConfig({ source: 'a', select: 'pdf' }),
			invalidConfig(/'skills\.select' must be a function/),
		);
		assert.throws(
			() => validateSkillsConfig({ source: 'a', scripts: true }),
			invalidConfig(/'skills\.scripts' must be an object with a 'sandbox'/),
		);
		assert.throws(
			() => validateSkillsConfig({ source: 'a', other: true }),
			invalidConfig(/'skills\.other' is not a skills option/),
		);
	});

	test('refuses tool names skills reserve', () => {
		assertNoReservedToolNames(['search']);
		assert.throws(() => assertNoReservedToolNames(['search', 'skills']), invalidConfig(/'skills' are reserved/));
		assert.throws(() => assertNoReservedToolNames([READ_SKILL_FILE_TOOL_NAME]), invalidConfig(/'readSkillFile'/));
	});
});

describe('SkillsView', () => {
	const root = project({
		'skills/pdf/SKILL.md': skillMd('pdf'),
		'skills/pdf/references/forms.md': 'forms',
		'skills/pdf/.env': 'SECRET=1',
		'skills/pdf/scripts/fill.py': 'print()',
	});
	const view = new SkillsView([...loadSkillCatalog(['skills'], root).skills.values()]);
	const text = async (path: string): Promise<string> => Buffer.from(await view.readFile(path)).toString('utf-8');

	test('reads and lists the listed files', async () => {
		assert.strictEqual(await text('/skills/pdf/references/forms.md'), 'forms');
		assert.deepStrictEqual(view.listFiles('/skills'), [{ name: 'pdf', isDir: true }]);
		assert.deepStrictEqual(
			view.listFiles('/skills/pdf/').map((f) => f.name),
			['SKILL.md', 'references'],
		);
	});

	test('refuses paths outside the listed files as not found', async () => {
		for (const path of [
			'/skills/pdf/.env',
			'/skills/pdf/scripts/fill.py',
			'/skills/pdf/../pdf/SKILL.md',
			'/skills/pdf/./SKILL.md',
			'/skills/pdf//SKILL.md',
			'/skills/pdf\\SKILL.md',
			'/skills/pdf/SKILL.md\0',
			'/skills/PDF/SKILL.md',
			'/skills/pdf/skill.md',
			'/skills/other/SKILL.md',
			'skills/pdf/SKILL.md',
			join(root, 'skills/pdf/SKILL.md'),
			'/etc/passwd',
		]) {
			await assert.rejects(view.readFile(path), (err: Error & { code?: string }) => err.code === 'ENOENT', path);
		}
		assert.throws(
			() => view.listFiles('/skills/pdf/scripts'),
			(err: Error & { code?: string }) => err.code === 'ENOENT',
		);
		assert.throws(
			() => view.listFiles('/'),
			(err: Error & { code?: string }) => err.code === 'ENOENT',
		);
	});

	test('says a folder is a folder', async () => {
		for (const path of ['/skills', '/skills/pdf', '/skills/pdf/references']) {
			await assert.rejects(view.readFile(path), (err: Error & { code?: string }) => err.code === 'EISDIR', path);
		}
	});

	test('refuses a listed file replaced by a symbolic link during the turn', async () => {
		const outside = project({ 'secret.txt': 'secret' });
		const local = project({ 'pdf/SKILL.md': skillMd('pdf'), 'pdf/a.md': 'a' });
		const localView = new SkillsView([...loadSkillCatalog(['pdf'], local).skills.values()]);
		rmSync(join(local, 'pdf/a.md'));
		symlinkSync(join(outside, 'secret.txt'), join(local, 'pdf/a.md'));
		await assert.rejects(
			localView.readFile('/skills/pdf/a.md'),
			(err: Error & { code?: string }) => err.code === 'ENOENT',
		);
	});
});

describe('createSkillsToolkit', () => {
	test('builds the plugin, the read tool and a read-only sandbox', async () => {
		const root = project({ 'pdf/SKILL.md': skillMd('pdf'), 'pdf/a.md': 'a' });
		const toolkit = await createSkillsToolkit([...loadSkillCatalog(['pdf'], root).skills.values()]);
		assert.strictEqual(toolkit.readTool.name, READ_SKILL_FILE_TOOL_NAME);
		assert.match(toolkit.readTool.description, /\/skills\/<skill name>\/<file>/);
		assert.strictEqual(Buffer.from(await toolkit.sandbox.readFile('/skills/pdf/a.md')).toString('utf-8'), 'a');
		await assert.rejects(toolkit.sandbox.writeFile('/skills/pdf/a.md', new Uint8Array()), /read-only/);
		await assert.rejects(toolkit.sandbox.removeFile('/skills/pdf/a.md'), /read-only/);
		await assert.rejects(async () => {
			for await (const _ of toolkit.sandbox.executeStreaming('ls')) {
				// not reached
			}
		}, /commands can't run in it/);
	});
});

describe('prepareSkillsPrompt', () => {
	function target(systemPrompt: string, state?: unknown) {
		const values = new Map<string, unknown>(state === undefined ? [] : [[SKILLS_STATE_KEY, state]]);
		return {
			systemPrompt,
			appState: {
				get: (key: string) => values.get(key),
				set: (key: string, value: unknown) => values.set(key, value),
			},
			values,
		};
	}

	test('adds the note once', () => {
		const agent = target('Be brief.');
		prepareSkillsPrompt(agent);
		prepareSkillsPrompt(agent);
		assert.strictEqual(agent.systemPrompt, `Be brief.${SKILLS_PROMPT_NOTE}`);
	});

	test('drops saved skills XML the restored prompt no longer holds', () => {
		const agent = target(`Be brief.${SKILLS_PROMPT_NOTE}`, {
			lastInjectedXml: '<skills>old</skills>',
			activated: ['pdf'],
		});
		prepareSkillsPrompt(agent);
		assert.deepStrictEqual(agent.values.get(SKILLS_STATE_KEY), { activated: ['pdf'] });
	});

	test('keeps saved skills XML the prompt still holds', () => {
		const state = { lastInjectedXml: '<skills>x</skills>' };
		const agent = target(`Be brief.${SKILLS_PROMPT_NOTE}\n<skills>x</skills>`, state);
		prepareSkillsPrompt(agent);
		assert.strictEqual(agent.values.get(SKILLS_STATE_KEY), state);
	});
});

describe('agentCoreAssetDir', () => {
	test('returns the folder of the module when it holds skills', () => {
		const root = project({ 'skills/pdf/SKILL.md': skillMd('pdf'), 'main.js': '' });
		assert.strictEqual(agentCoreAssetDir(pathToFileURL(join(root, 'main.js')).href), root);
	});

	test('refuses an asset without skills or a module URL that is not a file', () => {
		const root = project({ 'main.js': '' });
		assert.throws(
			() => agentCoreAssetDir(pathToFileURL(join(root, 'main.js')).href),
			invalidSkill(/not in its AgentCore asset/),
		);
		assert.throws(() => agentCoreAssetDir(undefined), invalidSkill(/not in its AgentCore asset/));
		assert.throws(
			() => agentCoreAssetDir('https://example.com/main.js'),
			invalidSkill(/not in its AgentCore asset/),
		);
	});
});

describe('copySkillsIntoAsset', () => {
	test('copies the listed files and replaces an earlier copy', () => {
		const root = project({
			'skills/pdf/SKILL.md': skillMd('pdf'),
			'skills/pdf/references/forms.md': 'forms',
			'skills/pdf/.env': 'SECRET=1',
			'skills/pdf/scripts/fill.py': 'print()',
		});
		const asset = project({ 'main.js': '', 'skills/stale/SKILL.md': 'old' });
		copySkillsIntoAsset(asset, [...loadSkillCatalog(['skills'], root).skills.values()]);
		assert.deepStrictEqual(readdirSync(join(asset, 'skills')), ['pdf']);
		assert.deepStrictEqual(readdirSync(join(asset, 'skills/pdf')).sort(), ['SKILL.md', 'references']);
		assert.strictEqual(readFileSync(join(asset, 'skills/pdf/references/forms.md'), 'utf-8'), 'forms');
		assert.ok(existsSync(join(asset, 'main.js')));

		// The copy reads back as the same catalog the runtime serves.
		const shipped = loadSkillCatalog(['skills'], asset);
		assert.deepStrictEqual(
			[...(shipped.skills.get('pdf')?.files.keys() ?? [])],
			['SKILL.md', 'references/forms.md'],
		);
	});

	test('removes the copy when the agent has no skills', () => {
		const asset = project({ 'skills/stale/SKILL.md': 'old' });
		copySkillsIntoAsset(asset, []);
		assert.ok(!existsSync(join(asset, 'skills')));
	});
});

describe('Agent with skills (local)', () => {
	interface ModelCall {
		systemPrompt: string;
		toolNames: string[];
		/** The tool results the model was sent, as text. */
		toolResults: string;
	}

	/**
	 * Script the canned model: each step is a tool call (name and input) or, for the last, an
	 * answer. Returns what each model call was sent.
	 */
	function scriptModel(t: TestContext, steps: readonly { tool: string; input: unknown }[]): ModelCall[] {
		const calls: ModelCall[] = [];
		t.mock.method(
			CannedProvider.prototype,
			'stream',
			async function* (
				messages: StrandsMessage[],
				options?: StrandsStreamOptions,
			): AsyncIterable<ModelStreamEvent> {
				const n = calls.length;
				calls.push({
					systemPrompt:
						typeof options?.systemPrompt === 'string'
							? options.systemPrompt
							: JSON.stringify(options?.systemPrompt ?? ''),
					toolNames: (options?.toolSpecs ?? []).map((spec) => spec.name),
					toolResults: JSON.stringify(
						messages.flatMap((m) => m.content.filter((block) => block.type === 'toolResultBlock')),
					),
				});
				const step = steps[n];
				yield { type: 'modelMessageStartEvent', role: 'assistant' };
				if (step) {
					yield {
						type: 'modelContentBlockStartEvent',
						start: { type: 'toolUseStart', name: step.tool, toolUseId: `skill-${n}` },
					};
					yield {
						type: 'modelContentBlockDeltaEvent',
						delta: { type: 'toolUseInputDelta', input: JSON.stringify(step.input) },
					};
					yield { type: 'modelContentBlockStopEvent' };
					yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
					return;
				}
				yield { type: 'modelContentBlockStartEvent' };
				yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'done' } };
				yield { type: 'modelContentBlockStopEvent' };
				yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
			},
		);
		return calls;
	}

	const files = {
		'pdf/SKILL.md': skillMd('pdf', 'Fill PDF forms.', 'Read references/forms.md first.'),
		'pdf/references/forms.md': 'FORM-RULES',
		'pdf/.env': 'SECRET=1',
		'csv/SKILL.md': skillMd('csv', 'Clean CSV files.'),
	};

	test('lists the skills and serves their files to the model', async (t) => {
		const source = localSkills(files);
		const calls = scriptModel(t, [
			{ tool: 'skills', input: { skill_name: 'pdf' } },
			{ tool: 'readSkillFile', input: { path: '/skills/pdf/references/forms.md' } },
			{ tool: 'readSkillFile', input: { path: '/skills/pdf/.env' } },
		]);
		const agent = new Agent(new Scope('test-skills-serve'), 'a', {
			systemPrompt: 'Be brief.',
			model: { local: { provider: 'canned' } },
			skills: { source },
		});
		const result = await (await agent.stream('fill my form', { userId: 'test-user' })).complete();
		assert.strictEqual(result.type, 'done');
		assert.strictEqual(calls.length, 4);

		const first = calls[0];
		assert.ok(first);
		assert.ok(first.systemPrompt.startsWith('Be brief.'));
		assert.ok(first.systemPrompt.includes(SKILLS_PROMPT_NOTE.trim()));
		assert.match(first.systemPrompt, /pdf/);
		assert.match(first.systemPrompt, /Fill PDF forms\./);
		assert.match(first.systemPrompt, /Clean CSV files\./);
		assert.ok(
			first.toolNames.includes('skills') && first.toolNames.includes('readSkillFile'),
			first.toolNames.join(),
		);

		assert.match(calls[1]?.toolResults ?? '', /Read references\/forms\.md first\./);
		assert.match(calls[2]?.toolResults ?? '', /FORM-RULES/);
		assert.doesNotMatch(calls[3]?.toolResults ?? '', /SECRET=1/);
		assert.match(calls[3]?.toolResults ?? '', /not found/i);
	});

	test('select limits a turn to the skills it names', async (t) => {
		const source = localSkills(files);
		const calls = scriptModel(t, [{ tool: 'readSkillFile', input: { path: '/skills/pdf/SKILL.md' } }]);
		const agent = new Agent(new Scope('test-skills-select'), 'a', {
			systemPrompt: 'test',
			model: { local: { provider: 'canned' } },
			toolContextSchema: z.object({ skills: z.array(z.string()) }),
			skills: { source, select: (context) => context.skills },
		});
		await (await agent.stream('hi', { userId: 'test-user', context: { skills: ['csv'] } })).complete();
		assert.match(calls[0]?.systemPrompt ?? '', /Clean CSV files\./);
		assert.doesNotMatch(calls[0]?.systemPrompt ?? '', /Fill PDF forms\./);
		assert.doesNotMatch(calls[1]?.toolResults ?? '', /Read references/);

		await assert.rejects(
			async () => (await agent.stream('hi', { userId: 'test-user', context: { skills: ['nope'] } })).complete(),
			(err: unknown) =>
				isBlocksError(err, AgentErrors.StreamFailed) &&
				/InvalidSkillException: skills\.select returned 'nope'/.test((err as Error).message),
		);
		// The failed turn didn't call the model.
		assert.strictEqual(calls.length, 2);
	});

	test('reads an edited skill on the next turn', async (t) => {
		const source = localSkills(files);
		const calls = scriptModel(t, []);
		const agent = new Agent(new Scope('test-skills-reread'), 'a', {
			systemPrompt: 'test',
			model: { local: { provider: 'canned' } },
			skills: { source },
		});
		await (await agent.stream('hi', { userId: 'test-user' })).complete();
		writeFileSync(join(source, 'csv/SKILL.md'), skillMd('csv', 'Tidy CSV files.'));
		await (await agent.stream('hi', { userId: 'test-user' })).complete();
		assert.match(calls[1]?.systemPrompt ?? '', /Tidy CSV files\./);
	});

	test('an agent without skills gets no skill tools or note', async (t) => {
		const calls = scriptModel(t, []);
		const agent = new Agent(new Scope('test-skills-none'), 'a', {
			systemPrompt: 'test',
			model: { local: { provider: 'canned' } },
		});
		await (await agent.stream('hi', { userId: 'test-user' })).complete();
		assert.strictEqual(calls[0]?.systemPrompt, 'test');
		assert.deepStrictEqual(calls[0]?.toolNames, []);
	});

	test('refuses a broken skill, a bad config, or a reserved tool name at construction', () => {
		const broken = localSkills({ 'pdf/SKILL.md': skillMd('other') });
		const model = { local: { provider: 'canned' as const } };
		assert.throws(
			() =>
				new Agent(new Scope('test-skills-bad-1'), 'a', {
					systemPrompt: 'test',
					model,
					skills: { source: broken },
				}),
			invalidSkill(/must match the folder name/),
		);
		assert.throws(
			() =>
				new Agent(new Scope('test-skills-bad-2'), 'a', { systemPrompt: 'test', model, skills: { source: [] } }),
			invalidConfig(/'skills\.source'/),
		);
		const source = localSkills(files);
		assert.throws(
			() =>
				new Agent(new Scope('test-skills-bad-3'), 'a', {
					systemPrompt: 'test',
					model,
					skills: { source },
					tools: (tool) => ({
						readSkillFile: tool({
							description: 'mine',
							parameters: z.object({}),
							handler: async () => ({}),
						}),
					}),
				}),
			invalidConfig(/'readSkillFile' are reserved/),
		);
	});

	describe('skill scripts', () => {
		const scriptFiles = { ...files, 'pdf/scripts/fill.py': 'print("filled")' };

		interface FakeSession {
			files: Map<string, string>;
			closed: boolean;
		}

		/** A sandbox that records what the agent does: sessions opened, attached, written and closed. */
		function fakeSandbox(isolated = true) {
			const sessions = new Map<string, FakeSession>();
			const log: string[] = [];
			let opened = 0;
			const handle = (id: string) => ({
				id,
				async writeFiles(written: { path: string; content: string | Uint8Array }[]) {
					const session = sessions.get(id);
					assert.ok(session && !session.closed, `wrote to ended session ${id}`);
					for (const f of written) {
						session.files.set(
							f.path,
							typeof f.content === 'string' ? f.content : Buffer.from(f.content).toString(),
						);
					}
					log.push(`write ${id} ${written.map((f) => f.path).join(' ')}`);
				},
				async close() {
					const session = sessions.get(id);
					if (session) session.closed = true;
					log.push(`close ${id}`);
				},
			});
			const sandbox: SkillScriptsSandbox = {
				async open() {
					const id = `s${++opened}`;
					sessions.set(id, { files: new Map(), closed: false });
					log.push(`open ${id}`);
					return handle(id);
				},
				async attach(id) {
					const session = sessions.get(id);
					return session && !session.closed ? handle(id) : null;
				},
				async isolation() {
					return isolated ? { isolated: true } : { isolated: false, reason: 'install the sandbox runtime' };
				},
				asAgentTools({ session }) {
					const tool = (name: string): SkillScriptsTool => ({
						description: `fake ${name}`,
						parameters: z.object({ path: z.string().optional(), command: z.string().optional() }),
						untrustedOutput: true,
						handler: async ({ input }) => {
							const id = await session({});
							const path = (input as { path?: string }).path ?? '';
							log.push(`${name} ${id}`);
							return { content: sessions.get(id)?.files.get(path) ?? null };
						},
					});
					return {
						runCommand: tool('runCommand'),
						readFile: tool('readFile'),
						writeFile: tool('writeFile'),
						editFile: tool('editFile'),
					};
				},
			};
			return { sandbox, sessions, log };
		}

		test('the agent opens a session, copies an activated skill into it, and closes it without a conversation', async (t) => {
			const source = localSkills(scriptFiles);
			const { sandbox, log } = fakeSandbox();
			const calls = scriptModel(t, [
				{ tool: 'skills', input: { skill_name: 'pdf' } },
				{ tool: 'readSkillFile', input: { path: '/skills/pdf/scripts/fill.py' } },
				{ tool: 'readFile', input: { path: 'skills/pdf/scripts/fill.py' } },
			]);
			const agent = new Agent(new Scope('test-skill-scripts-agent'), 'a', {
				systemPrompt: 'test',
				model: { local: { provider: 'canned' } },
				skills: { source, scripts: { sandbox } },
			});
			const result = await (await agent.stream('fill', { userId: 'test-user' })).complete();
			assert.strictEqual(result.type, 'done');

			const first = calls[0];
			assert.ok(first);
			assert.ok(first.systemPrompt.includes(skillsPromptNote('agent').trim()));
			assert.ok(!first.systemPrompt.includes(SKILLS_PROMPT_NOTE.trim()));
			for (const name of ['runCommand', 'readFile', 'writeFile', 'editFile']) {
				assert.ok(first.toolNames.includes(name), first.toolNames.join());
			}
			// scripts/ is readable at /skills/ and copied into the session with the rest of the skill.
			assert.match(calls[2]?.toolResults ?? '', /filled/);
			assert.match(calls[3]?.toolResults ?? '', /filled/);
			assert.deepStrictEqual(log, [
				'open s1',
				'write s1 skills/pdf/SKILL.md skills/pdf/references/forms.md skills/pdf/scripts/fill.py',
				'readFile s1',
				'close s1',
			]);
		});

		test('a conversation keeps its session, and gets a new one with the skills copied again when it ended', async (t) => {
			const source = localSkills(scriptFiles);
			const { sandbox, sessions, log } = fakeSandbox();
			const agent = new Agent(new Scope('test-skill-scripts-conversation'), 'a', {
				systemPrompt: 'test',
				model: { local: { provider: 'canned' } },
				skills: { source, scripts: { sandbox } },
			});
			const conversationId = await agent.createConversationId('test-user');
			const turn = async (steps: readonly { tool: string; input: unknown }[]) => {
				t.mock.restoreAll();
				scriptModel(t, steps);
				const result = await (await agent.stream('go', { userId: 'test-user', conversationId })).complete();
				assert.strictEqual(result.type, 'done');
			};
			const read = { tool: 'readFile', input: { path: 'skills/pdf/SKILL.md' } };

			await turn([{ tool: 'skills', input: { skill_name: 'pdf' } }, read]);
			await turn([read]);
			assert.deepStrictEqual(
				log.filter((l) => !l.startsWith('readFile')),
				['open s1', 'write s1 skills/pdf/SKILL.md skills/pdf/references/forms.md skills/pdf/scripts/fill.py'],
			);

			const first = sessions.get('s1');
			assert.ok(first);
			first.closed = true;
			await turn([read]);
			assert.deepStrictEqual(log.slice(-3), [
				'open s2',
				'write s2 skills/pdf/SKILL.md skills/pdf/references/forms.md skills/pdf/scripts/fill.py',
				'readFile s2',
			]);
		});

		test("copies activated skills into the app's session and adds no tools", async (t) => {
			const source = localSkills(scriptFiles);
			const { sandbox, sessions } = fakeSandbox();
			const app = await sandbox.open();
			const calls = scriptModel(t, [{ tool: 'skills', input: { skill_name: 'pdf' } }]);
			const agent = new Agent(new Scope('test-skill-scripts-app'), 'a', {
				systemPrompt: 'test',
				model: { local: { provider: 'canned' } },
				toolContextSchema: z.object({ sandboxSessionId: z.string() }),
				skills: { source, scripts: { sandbox, session: (context) => context.sandboxSessionId } },
			});
			await (await agent.stream('go', { userId: 'test-user', context: { sandboxSessionId: app.id } })).complete();
			assert.ok(!(calls[0]?.toolNames ?? []).includes('runCommand'));
			assert.ok(calls[0]?.systemPrompt.includes(skillsPromptNote('app').trim()));
			const session = sessions.get(app.id);
			assert.strictEqual(session?.files.get('skills/pdf/scripts/fill.py'), 'print("filled")');
			// The app's session is the app's to close.
			assert.strictEqual(session.closed, false);
		});

		test('refuses to run scripts without isolation in local dev unless allowed', async (t) => {
			const source = localSkills(scriptFiles);
			const { sandbox } = fakeSandbox(false);
			scriptModel(t, []);
			const agent = new Agent(new Scope('test-skill-scripts-unisolated'), 'a', {
				systemPrompt: 'test',
				model: { local: { provider: 'canned' } },
				skills: { source, scripts: { sandbox } },
			});
			await assert.rejects(
				async () => (await agent.stream('go', { userId: 'test-user' })).complete(),
				(err: unknown) =>
					/without isolation \(install the sandbox runtime\)/.test((err as Error).message) &&
					(err as Error).message.includes(`${ALLOW_UNSANDBOXED_ENV}=1`),
			);
			t.after(() => {
				delete process.env[ALLOW_UNSANDBOXED_ENV];
			});
			process.env[ALLOW_UNSANDBOXED_ENV] = '1';
			const result = await (await agent.stream('go', { userId: 'test-user' })).complete();
			assert.strictEqual(result.type, 'done');
		});

		test('without scripts, scripts/ is neither shipped nor readable', () => {
			const root = project({ 'pdf/SKILL.md': skillMd('pdf'), 'pdf/scripts/fill.py': 'x' });
			const hidden = loadSkillCatalog(['pdf'], root);
			assert.ok(!hidden.skills.get('pdf')?.files.has('scripts/fill.py'));
			assert.ok(hidden.skipped.some((p) => p.includes('scripts/')));
			const shown = loadSkillCatalog(['pdf'], root, { includeScripts: true });
			assert.ok(shown.skills.get('pdf')?.files.has('scripts/fill.py'));
		});

		test('reserves the sandbox tool names only when the agent owns the session', () => {
			assert.throws(() => assertNoReservedToolNames(['runCommand'], 'agent'), invalidConfig(/'runCommand'/));
			assert.doesNotThrow(() => assertNoReservedToolNames(['runCommand'], 'app'));
			assert.doesNotThrow(() => assertNoReservedToolNames(['runCommand']));
		});

		test('checks the scripts option', () => {
			const { sandbox } = fakeSandbox();
			assert.doesNotThrow(() => validateSkillsConfig({ source: 'a', scripts: { sandbox } }));
			assert.throws(() => validateSkillsConfig({ source: 'a', scripts: {} }), invalidConfig(/'skills\.scripts/));
			assert.throws(
				() => validateSkillsConfig({ source: 'a', scripts: { sandbox: {} } }),
				invalidConfig(/'skills\.scripts\.sandbox'/),
			);
			assert.throws(
				() => validateSkillsConfig({ source: 'a', scripts: { sandbox, session: 'id' } }),
				invalidConfig(/'skills\.scripts\.session'/),
			);
		});

		test('replaces the note for another scripts setting in a restored prompt', () => {
			const agent = { systemPrompt: `Be brief.${SKILLS_PROMPT_NOTE}`, appState: new Map<string, unknown>() };
			prepareSkillsPrompt(agent, skillsPromptNote('agent'));
			assert.strictEqual(agent.systemPrompt, `Be brief.${skillsPromptNote('agent')}`);
		});
	});
});
