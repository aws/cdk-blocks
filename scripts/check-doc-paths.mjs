#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Checks that contributor Markdown cites only repository paths that exist.
 *
 *   node scripts/check-doc-paths.mjs   # report dead paths and exit 1 when any exist
 *
 * Scanned files: root AGENTS.md and CONTRIBUTING.md, docs/**\/*.md,
 * native/**\/AGENTS.md, packages/<pkg>/DESIGN.md and packages/blocks/VPC-DESIGN.md.
 *
 * A cited path is either the target of a relative Markdown link, or a code span
 * that starts with one of the repository's top-level directories. In a
 * packages/<pkg>/ design doc a code span starting with `src/` also counts and
 * resolves against that package. Fenced code blocks are not scanned. Code spans
 * with placeholders or globs, and paths under generated directories, are skipped.
 *
 * A line may cite a path that no longer exists when the same line says so with
 * one of: removed, deleted, renamed, replaced by, formerly.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Top-level directories a code span must start with to count as a repository path. */
const TOP_LEVEL_DIRS = ['packages', 'scripts', 'docs', 'test-apps', 'native', '.github', 'tasks', 'test-infra'];

/** Path segments that mark generated or ignored output, which a clean checkout does not have. */
const GENERATED_SEGMENTS = new Set(['dist', 'node_modules', '.cdk-blocks', 'cdk.out']);

const SCANNED = [
	/^AGENTS\.md$/,
	/^CONTRIBUTING\.md$/,
	/^docs\/.+\.md$/,
	/^native\/(.+\/)?AGENTS\.md$/,
	/^packages\/[^/]+\/DESIGN\.md$/,
	/^packages\/blocks\/VPC-DESIGN\.md$/,
];

const HISTORICAL = /\b(removed|deleted|renamed|replaced by|formerly)\b/i;
const PLACEHOLDER = /[<{*…]|\.\.\./;
const FENCE = /^\s*(`{3,}|~{3,})/;
const CODE_SPAN_ROOT = new RegExp(`^(${TOP_LEVEL_DIRS.map((d) => d.replace('.', '\\.')).join('|')})/`);
const PACKAGE_DOC = /^(packages\/[^/]+)\/[^/]+$/;
const LINK = /\]\(\s*(?:<([^>]*)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** True when the repo-relative Markdown file is in scope for this check. */
export function isScanned(file) {
	return SCANNED.some((pattern) => pattern.test(file));
}

/** Splits one line into its code spans and the same line with those spans blanked out. */
function splitCodeSpans(line) {
	const spans = [];
	let prose = '';
	let i = 0;
	while (i < line.length) {
		if (line[i] !== '`') {
			prose += line[i++];
			continue;
		}
		let open = i;
		while (line[open] === '`') open++;
		const ticks = line.slice(i, open);
		let close = line.indexOf(ticks, open);
		while (close !== -1 && (line[close + ticks.length] === '`' || line[close - 1] === '`')) {
			while (line[close] === '`') close++;
			close = line.indexOf(ticks, close);
		}
		if (close === -1) {
			prose += ticks;
			i = open;
			continue;
		}
		spans.push(line.slice(open, close));
		prose += ' '.repeat(close + ticks.length - i);
		i = close + ticks.length;
	}
	return { spans, prose };
}

function isGenerated(path) {
	return path.split('/').some((segment) => GENERATED_SEGMENTS.has(segment));
}

/** Resolves a link target to a repo-relative path, or undefined when it is not a repository path. */
function resolveLink(target, file) {
	if (target === '' || target.startsWith('#') || target.startsWith('//') || SCHEME.test(target)) return undefined;
	let path = target.replace(/[#?].*$/, '').replace(/:\d+(-\d+)?$/, '');
	try {
		path = decodeURIComponent(path);
	} catch {
		// Keep the raw text; it will be reported as a dead path.
	}
	if (path === '') return undefined;
	return path.startsWith('/') ? posix.normalize(path.slice(1)) : posix.normalize(posix.join(posix.dirname(file), path));
}

/** Resolves a code span to a repo-relative path, or undefined when it is not unambiguously one. */
function resolveCodeSpan(span, file) {
	if (PLACEHOLDER.test(span)) return undefined;
	const token = span.trim().split(/\s+/)[0] ?? '';
	const path = token.replace(/[:#].*$/, '').replace(/[.,;)]+$/, '');
	if (CODE_SPAN_ROOT.test(path)) return posix.normalize(path);
	const packageDoc = PACKAGE_DOC.exec(file);
	if (packageDoc && path.startsWith('src/')) return posix.normalize(`${packageDoc[1]}/${path}`);
	return undefined;
}

/**
 * Extracts the repository paths a Markdown document cites.
 *
 * @param markdown - The document text.
 * @param file - The document's repo-relative path, used to resolve relative links and package-relative `src/` spans.
 * @returns One entry per citation: the 1-based line, the text as written, and the repo-relative path it resolves to.
 */
export function extractCitedPaths(markdown, file) {
	const cited = [];
	let fence;
	markdown.split('\n').forEach((line, index) => {
		const marker = FENCE.exec(line)?.[1];
		if (fence) {
			if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
			return;
		}
		if (marker) {
			fence = marker;
			return;
		}
		if (HISTORICAL.test(line)) return;
		const { spans, prose } = splitCodeSpans(line);
		const add = (text, path) => {
			if (path !== undefined && !isGenerated(path)) cited.push({ line: index + 1, text, path });
		};
		for (const match of prose.matchAll(LINK)) {
			const target = match[1] ?? match[2];
			add(target, resolveLink(target, file));
		}
		// A nested doc (native/kotlin/AGENTS.md) may name its own `scripts/x.sh`: a code span is
		// alive when it exists at the repository root or beside the citing file.
		for (const span of spans) {
			const path = resolveCodeSpan(span, file);
			if (path === undefined || isGenerated(path)) continue;
			cited.push({ line: index + 1, text: span, path, local: posix.normalize(posix.join(posix.dirname(file), path)) });
		}
	});
	return cited;
}

/**
 * Returns the citations in `files` whose path does not exist.
 *
 * @param files - Repo-relative Markdown paths to scan.
 * @param read - Returns the text of a repo-relative file.
 * @param exists - Returns true when a repo-relative file or directory exists.
 */
export function findDeadPaths(files, read, exists) {
	return files.flatMap((file) =>
		extractCitedPaths(read(file), file)
			.filter(({ path, local }) => !exists(path) && !(local !== undefined && exists(local)))
			.map(({ local, ...citation }) => ({ file, ...citation })),
	);
}

function main() {
	const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: repoRoot,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	})
		.split('\0')
		.filter(Boolean);
	const known = new Set(['.']);
	for (const path of listed) {
		for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) known.add(path.slice(0, end));
		known.add(path);
	}
	const exists = (path) => {
		const bare = path.replace(/\/+$/, '');
		return known.has(bare) && existsSync(join(repoRoot, bare));
	};
	const files = listed.filter((file) => isScanned(file) && existsSync(join(repoRoot, file)));
	const dead = findDeadPaths(files, (file) => readFileSync(join(repoRoot, file), 'utf8'), exists);
	if (dead.length === 0) {
		console.log(`check-doc-paths: ${files.length} files, every cited repository path exists.`);
		return;
	}
	for (const { file, line, text, path } of dead) {
		const resolved = text === path ? '' : ` (resolves to ${path})`;
		console.error(`${file}:${line}: \`${text}\`${resolved} does not exist`);
	}
	console.error(
		`\ncheck-doc-paths: ${dead.length} dead path(s). Update the path, or say on that line that it was removed/renamed.`,
	);
	process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
