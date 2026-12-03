// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Code that shows what a customer writes must compile without casts: the
// templates `create-blocks-app` copies, and the comprehensive test app. A cast
// there (`as any`, an `any` type, `as unknown as`, `@ts-ignore`, an unexplained
// `@ts-expect-error`) means a public type is wrong, and the customer will need
// the same cast. scripts/cast-ratchet.json holds the casts each file already
// has; a file's count may only go down.
//
// A `@ts-expect-error` followed by `--` or `—` and an explanation is a type
// test: it asserts that the next line does not compile, and is not counted.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

export const SCANNED_DIRS = [
	'packages/create-blocks-app/templates',
	'test-apps/comprehensive/test',
	'test-apps/comprehensive/cdk-blocks',
];
const RATCHET_FILE = 'scripts/cast-ratchet.json';
const SOURCE_FILE = /(?<!\.d)\.tsx?$/;
const DIRECTIVE = /^(?:\/\/\/?|\/\*+)\s*@(ts-ignore|ts-expect-error)\b\s*(.*)/;
const EXPLANATION = /^(?:--|—)\s*[^\s*]/;

function unwrapped(expression) {
	return ts.isParenthesizedExpression(expression) ? unwrapped(expression.expression) : expression;
}

/**
 * The casts in one TypeScript source text, as `{ line, kind }` in source
 * order. `kind` is `as any`, `any type`, `as unknown as`, `@ts-ignore` or
 * `@ts-expect-error`.
 */
export function findCasts(sourceText, fileName) {
	const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
	const casts = [];
	const seenComments = new Set();
	const add = (pos, kind) => casts.push({ pos, kind });

	const visitComments = (token) => {
		if (token.kind === ts.SyntaxKind.JsxText) return;
		const ranges = [
			...(ts.getLeadingCommentRanges(sourceText, token.getFullStart()) ?? []),
			...(ts.getTrailingCommentRanges(sourceText, token.end) ?? []),
		];
		for (const { pos, end } of ranges) {
			if (seenComments.has(pos)) continue;
			seenComments.add(pos);
			const directive = DIRECTIVE.exec(sourceText.slice(pos, end));
			if (!directive) continue;
			if (directive[1] === 'ts-ignore' || !EXPLANATION.test(directive[2])) add(pos, `@${directive[1]}`);
		}
	};

	const visit = (node) => {
		const assertion = ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
		if (assertion && node.type.kind === ts.SyntaxKind.AnyKeyword) {
			add(node.type.getStart(sourceFile), 'as any');
		} else if (assertion) {
			const inner = unwrapped(node.expression);
			if (
				(ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
				inner.type.kind === ts.SyntaxKind.UnknownKeyword
			) {
				add(inner.type.getStart(sourceFile), 'as unknown as');
			}
		} else if (node.kind === ts.SyntaxKind.AnyKeyword) {
			const parent = node.parent;
			const castTarget = (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) && parent.type === node;
			if (!castTarget) add(node.getStart(sourceFile), 'any type');
		}
		const children = node.getChildren(sourceFile);
		if (children.length === 0) visitComments(node);
		for (const child of children) visit(child);
	};
	visit(sourceFile);

	return casts
		.sort((a, b) => a.pos - b.pos)
		.map(({ pos, kind }) => ({ line: sourceFile.getLineAndCharacterOfPosition(pos).line + 1, kind }));
}

/**
 * The casts of every `.ts`/`.tsx` file under `dirs` (relative to `rootDir`),
 * as a Map of repo-relative path to `findCasts` result. Files without casts,
 * `node_modules` and `.d.ts` files are left out.
 */
export function scanCasts(rootDir, dirs = SCANNED_DIRS) {
	const found = new Map();
	for (const dir of dirs) {
		if (!existsSync(join(rootDir, dir))) continue;
		const files = readdirSync(join(rootDir, dir), { recursive: true })
			.map((file) => `${dir}/${file.replaceAll('\\', '/')}`)
			.filter((file) => SOURCE_FILE.test(file) && !file.split('/').includes('node_modules'))
			.sort();
		for (const file of files) {
			const casts = findCasts(readFileSync(join(rootDir, file), 'utf8'), file);
			if (casts.length > 0) found.set(file, casts);
		}
	}
	return found;
}

function describeCasts(casts) {
	return casts.map(({ line, kind }) => `    line ${line}: ${kind}`).join('\n');
}

/**
 * Compares scanned casts with the ratchet (file → tolerated count). Returns
 * one message per file whose count differs from its entry.
 */
export function ratchetProblems(found, ratchet) {
	const problems = [];
	for (const [file, casts] of found) {
		const allowed = ratchet[file] ?? 0;
		if (casts.length <= allowed) continue;
		const had = file in ratchet ? `${allowed} recorded in ${RATCHET_FILE}` : `none recorded in ${RATCHET_FILE}`;
		problems.push(
			`${file} has ${casts.length} cast(s), ${had}. This code shows what a customer writes, so a cast here means a public type is wrong: ` +
				`fix the type the cast works around, in the block's packages/bb-*/src/types.ts, and delete the cast. ` +
				`A @ts-expect-error that asserts a compile error on purpose is not counted when it explains itself: // @ts-expect-error -- <why this must not compile>.\n` +
				`  Casts in the file now:\n${describeCasts(casts)}`,
		);
	}
	for (const [file, allowed] of Object.entries(ratchet)) {
		const count = found.get(file)?.length ?? 0;
		if (count < allowed) {
			problems.push(
				`${file} has ${count} cast(s), fewer than the ${allowed} recorded in ${RATCHET_FILE}. Run 'node scripts/check-casts.mjs --update' and commit ${RATCHET_FILE} to lock in the improvement.`,
			);
		}
	}
	return problems;
}

/**
 * The ratchet after `--update`: entries sorted by file, each lowered to the
 * file's count and removed at zero. A count above its entry is written only
 * with `allowIncrease`; without it the entry stays as it was.
 */
export function updatedRatchet(found, ratchet, allowIncrease = false) {
	const files = new Set([...found.keys(), ...Object.keys(ratchet)]);
	const next = {};
	for (const file of [...files].sort()) {
		const count = found.get(file)?.length ?? 0;
		const value = allowIncrease ? count : Math.min(count, ratchet[file] ?? 0);
		if (value > 0) next[file] = value;
	}
	return next;
}

function main(argv) {
	const { values } = parseArgs({
		args: argv,
		options: { root: { type: 'string' }, update: { type: 'boolean' }, 'allow-increase': { type: 'boolean' } },
	});
	if (values['allow-increase'] && !values.update) throw new Error('--allow-increase only applies with --update');
	const root = resolve(values.root ?? join(import.meta.dirname, '..'));
	const ratchetPath = join(root, RATCHET_FILE);
	if (!existsSync(ratchetPath)) {
		throw new Error(`${RATCHET_FILE} is missing: restore it from git (git checkout origin/main -- ${RATCHET_FILE})`);
	}
	let ratchet = JSON.parse(readFileSync(ratchetPath, 'utf8'));
	const found = scanCasts(root);

	if (values.update) {
		ratchet = updatedRatchet(found, ratchet, values['allow-increase']);
		writeFileSync(ratchetPath, `${JSON.stringify(ratchet, null, '\t')}\n`);
		console.log(`check-casts: wrote ${RATCHET_FILE}`);
	}

	const problems = ratchetProblems(found, ratchet);
	for (const problem of problems) console.error(`${problem}\n`);
	if (problems.length > 0) {
		console.error(`check-casts: ${problems.length} file(s) do not match ${RATCHET_FILE}`);
		process.exit(1);
	}
	const total = Object.values(ratchet).reduce((sum, count) => sum + count, 0);
	console.log(`check-casts: no new casts (${total} recorded in ${RATCHET_FILE})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main(process.argv.slice(2));
	} catch (err) {
		console.error(`check-casts: ${err.message}`);
		process.exit(1);
	}
}
