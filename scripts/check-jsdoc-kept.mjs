#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Checks that a change does not remove or gut the JSDoc of an exported
 * declaration. The JSDoc on exported functions, classes, interfaces, types,
 * enums, constants and their public members is what customers read on hover
 * and in autocomplete, so losing it is a regression even when the code works.
 *
 *   node scripts/check-jsdoc-kept.mjs                      # merge-base with origin/main vs working tree
 *   node scripts/check-jsdoc-kept.mjs --base <ref>         # <ref> vs working tree
 *   node scripts/check-jsdoc-kept.mjs --base <a> --head <b>  # <a> vs <b>, both read from git
 *
 * Every non-test packages/<pkg>/src/**\/*.ts file that differs between the two
 * sides is parsed (syntax only) on both sides. A declaration that had a JSDoc
 * block on the base side and still exists on the head side fails when:
 *
 *   - it has no JSDoc block any more;
 *   - a `@param` it had is gone while the parameter is still there;
 *   - it had `@returns`, `@throws` or `@example` and has none of that kind any
 *     more, while its signature is unchanged;
 *   - its JSDoc is less than a quarter (SHRINK_RATIO) as long as before, while
 *     its signature is unchanged.
 *
 * A declaration that was deleted, renamed or replaced by another kind of
 * declaration (a class that became a type alias, say) is not a failure, and
 * neither is a deleted file. A renamed file is compared against its old path.
 * A JSDoc block that opens the file and still opens it, now above an import or
 * another statement, is the file's own description and not a lost JSDoc.
 *
 * The limits come from replaying the 400 commits on main before 47f10fb33 that
 * touch package sources. Comparing length at one half flagged three commits
 * that rewrote a doc because the behaviour changed and none that gutted one,
 * and tags were dropped where a return type changed; hence one quarter, and
 * the tag and length rules stand down when the signature changed, because
 * then the old text describes something that is gone. `@param` names are
 * compared without leading underscores because `@param options` documents a
 * parameter named `_options`.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A JSDoc shorter than this fraction of its old length counts as truncated. */
export const SHRINK_RATIO = 0.25;

const SOURCE_PATHSPEC = ':(glob)packages/*/src/**/*.ts';
const TEST_FILE = /(\.test|-test|\.d)\.ts$|\/__fixtures__\//;

/** Key of the entry that records the JSDoc block opening a file, whatever statement it sits on. */
const FILE_DOC = '(file)';

const TAG_KINDS = { returns: '@returns', return: '@returns', throws: '@throws', exception: '@throws', example: '@example' };

/**
 * @typedef {object} SymbolDoc
 * @property {string} kind Syntax kind of the declaration, for example `ClassDeclaration`.
 * @property {string} signature The declaration's text without its body, members and extra whitespace.
 * @property {boolean} opensFile Whether the declaration is the first statement of the file.
 * @property {number} docLength Length of the JSDoc text with comment markers and whitespace runs removed; 0 when there is no JSDoc block.
 * @property {string[]} paramTags Names documented with `@param`, without leading underscores.
 * @property {string[]} tagKinds Which of `@returns`, `@throws` and `@example` the JSDoc has.
 * @property {string[]} params Names of the declaration's parameters, without leading underscores.
 */

/**
 * Lists the exported declarations of one TypeScript file and the public
 * members of its exported classes, interfaces, object types and enums, each
 * with what its JSDoc block holds. Keys read `KVStore`, `KVStore.get` or
 * `EmailMessage.to`; the second and later declarations that share a name
 * (overloads, a getter and its setter) are keyed `name#2`, `name#3`.
 *
 * @param {string} sourceText
 * @param {string} fileName
 * @returns {Map<string, SymbolDoc>}
 */
export function documentedSymbols(sourceText, fileName) {
	const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, false);
	const symbols = new Map();
	const text = (node) => sourceText.slice(node.getStart(sourceFile), node.end);
	const paramName = (node) => text(node).replace(/^_+/, '');
	const docLength = (comment) =>
		comment
			.replace(/^\/\*\*|\*\/$/g, '')
			.replace(/^\s*\*/gm, '')
			.replace(/\s+/g, ' ')
			.trim().length;

	const callableOf = (node) => {
		if (!node) return undefined;
		if (node.parameters) return node;
		if (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) return callableOf(node.initializer);
		if (ts.isPropertySignature(node) || ts.isTypeAliasDeclaration(node)) return callableOf(node.type);
		return undefined;
	};

	const add = (key, node, docHost = node) => {
		let unique = key;
		for (let n = 2; symbols.has(unique); n++) unique = `${key}#${n}`;
		const jsDoc = docHost.jsDoc?.at(-1);
		const tags = jsDoc?.tags ?? [];
		const callable = callableOf(node);
		const members = node.members ?? (node.type && ts.isTypeLiteralNode(node.type) ? node.type.members : undefined);
		const signatureEnd = members?.pos ?? callable?.body?.pos ?? node.end;
		symbols.set(unique, {
			kind: ts.SyntaxKind[node.kind],
			signature: sourceText.slice(node.getStart(sourceFile), signatureEnd).replace(/\s+/g, ' ').trim(),
			opensFile: docHost === sourceFile.statements[0],
			docLength: jsDoc ? docLength(text(jsDoc)) : 0,
			paramTags: tags.filter(ts.isJSDocParameterTag).map((tag) => paramName(tag.name)),
			tagKinds: [...new Set(tags.map((tag) => TAG_KINDS[tag.tagName.text]).filter(Boolean))],
			params: (callable?.parameters ?? []).map((parameter) => paramName(parameter.name)),
		});
	};

	const isPrivate = (member) =>
		(member.name && ts.isPrivateIdentifier(member.name)) ||
		member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword);

	const addMembers = (prefix, members) => {
		for (const member of members) {
			if (isPrivate(member)) continue;
			if (ts.isConstructorDeclaration(member)) {
				add(`${prefix}.constructor`, member);
				continue;
			}
			if (!member.name) continue;
			const key = `${prefix}.${text(member.name)}`;
			add(key, member);
			if (ts.isPropertySignature(member) && member.type && ts.isTypeLiteralNode(member.type)) {
				addMembers(key, member.type.members);
			}
		}
	};

	const exportedLater = new Set();
	for (const statement of sourceFile.statements) {
		if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier) continue;
		if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
		for (const element of statement.exportClause.elements) exportedLater.add((element.propertyName ?? element.name).text);
	}
	const isExported = (statement, name) =>
		statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) || exportedLater.has(name);

	for (const statement of sourceFile.statements) {
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				const name = text(declaration.name);
				if (isExported(statement, name)) add(name, declaration, statement);
			}
			continue;
		}
		const name = statement.name?.text ?? 'default';
		if (!isExported(statement, name)) continue;
		if (ts.isFunctionDeclaration(statement)) {
			add(name, statement);
		} else if (ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isEnumDeclaration(statement)) {
			add(name, statement);
			addMembers(name, statement.members);
		} else if (ts.isTypeAliasDeclaration(statement)) {
			add(name, statement);
			if (ts.isTypeLiteralNode(statement.type)) addMembers(name, statement.type.members);
		}
	}

	const first = sourceFile.statements[0];
	const opening =
		first && ts.getLeadingCommentRanges(sourceText, first.pos)?.findLast((range) => sourceText.startsWith('/**', range.pos));
	if (opening && ![...symbols.values()].some((symbol) => symbol.opensFile)) {
		symbols.set(FILE_DOC, {
			kind: 'SourceFile',
			signature: '',
			opensFile: true,
			docLength: docLength(sourceText.slice(opening.pos, opening.end)),
			paramTags: [],
			tagKinds: [],
			params: [],
		});
	}
	return symbols;
}

/**
 * Compares the declarations of one file before and after a change and lists
 * what documentation was lost on declarations that still exist.
 *
 * @param {Map<string, SymbolDoc>} baseSymbols
 * @param {Map<string, SymbolDoc>} headSymbols
 * @returns {{ symbol: string, lost: string }[]}
 */
export function lostDocs(baseSymbols, headSymbols) {
	const findings = [];
	const fileDocKept = (base) => base.opensFile && (headSymbols.get(FILE_DOC)?.docLength ?? 0) >= base.docLength;
	for (const [symbol, base] of baseSymbols) {
		const head = headSymbols.get(symbol);
		if (symbol === FILE_DOC || !head || head.kind !== base.kind || base.docLength === 0) continue;
		if (head.docLength === 0) {
			if (!fileDocKept(base)) findings.push({ symbol, lost: 'the whole JSDoc block was removed' });
			continue;
		}
		for (const name of base.paramTags) {
			if (head.params.includes(name) && !head.paramTags.includes(name)) {
				findings.push({ symbol, lost: `\`@param ${name}\` was removed but the parameter \`${name}\` is still there` });
			}
		}
		if (head.signature !== base.signature) continue;
		for (const kind of base.tagKinds) {
			if (!head.tagKinds.includes(kind)) findings.push({ symbol, lost: `every \`${kind}\` tag was removed` });
		}
		if (head.docLength < base.docLength * SHRINK_RATIO) {
			findings.push({
				symbol,
				lost: `the JSDoc was cut from ${base.docLength} to ${head.docLength} characters, less than a quarter of what it was`,
			});
		}
	}
	return findings;
}

function git(...args) {
	return execFileSync('git', args, {
		cwd: repoRoot,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function requireCommit(flag, ref) {
	try {
		git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
	} catch {
		throw new Error(`${flag} ${ref}: git does not know this ref. Fetch it first, or pass a commit, branch or tag that exists.`);
	}
}

function optionValue(argv, flag) {
	const index = argv.indexOf(flag);
	if (index === -1) return undefined;
	const value = argv[index + 1];
	if (!value) throw new Error(`${flag} needs a git ref after it, for example \`${flag} origin/main\`.`);
	return value;
}

function defaultBase() {
	try {
		return git('merge-base', 'origin/main', 'HEAD').trim();
	} catch {
		throw new Error(
			'Cannot find the commit this branch started from: `git merge-base origin/main HEAD` failed. ' +
				'Run `git fetch origin main` (with full history, not a shallow clone), or pass the base yourself with `--base <ref>`.',
		);
	}
}

/**
 * Lists the non-test source files that differ between the two sides, as
 * `{ basePath, headPath }`. Files added or deleted on the head side are left out.
 *
 * @param {string} base
 * @param {string | undefined} head Git ref, or undefined for the working tree.
 */
function changedSourceFiles(base, head) {
	const refs = head ? [base, head] : [base];
	const lines = git('diff', '--name-status', '-M', '--diff-filter=MR', ...refs, '--', SOURCE_PATHSPEC).split('\n');
	const files = [];
	for (const line of lines.filter(Boolean)) {
		const [, basePath, headPath = basePath] = line.split('\t');
		if (!TEST_FILE.test(headPath)) files.push({ basePath, headPath });
	}
	return files;
}

function main() {
	const argv = process.argv.slice(2);
	const base = optionValue(argv, '--base') ?? defaultBase();
	const head = optionValue(argv, '--head');
	if (head) requireCommit('--head', head);
	requireCommit('--base', base);

	const files = changedSourceFiles(base, head);
	const findings = [];
	for (const { basePath, headPath } of files) {
		const baseText = git('show', `${base}:${basePath}`);
		const headText = head ? git('show', `${head}:${headPath}`) : readFileSync(join(repoRoot, headPath), 'utf8');
		for (const finding of lostDocs(documentedSymbols(baseText, basePath), documentedSymbols(headText, headPath))) {
			findings.push({ ...finding, basePath, headPath });
		}
	}

	if (findings.length === 0) {
		console.log(`No exported declaration lost JSDoc in ${files.length} changed source file(s).`);
		return;
	}
	console.error(`${findings.length} exported declaration(s) lost JSDoc that customers see on hover and in autocomplete:\n`);
	for (const { headPath, basePath, symbol, lost } of findings) {
		console.error(`  ${headPath}: ${symbol}: ${lost}.`);
		console.error(`    Fix: restore the JSDoc from \`git show ${base}:${basePath}\`, then add to it.`);
	}
	console.error(
		'\nKeep everything the old JSDoc said (examples, parameter notes, limits) and add to it when behaviour changes. ' +
			'Deleting or renaming the declaration itself is fine.',
	);
	process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
