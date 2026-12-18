// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * AWS Blocks static architecture & backpressure checker.
 *
 * Turns AGENTS.md Core Rules into fast, deterministic, AI-readable diagnostics
 * with actionable fix hints so coding agents and contributors can self-correct.
 *
 * Rules:
 *   BB001  missing-synth-guard       index.mock.ts public methods must have synthGuard() stubs in index.cdk.ts
 *   BB002  unbranded-error-throw     BB runtime/mock code must use blocksError() / brandBlocksError(), not raw Error
 *   BB003  enumerable-error-cause    Never attach Error.cause enumerably (leaks SDK metadata/$metadata/ARNs)
 *   BB004  no-handler-add-env        Use registerConfig() instead of handler.addEnvironment()
 *   BB005  no-root-route             RawRoute / route definitions must not use root '/'
 *   BB006  no-module-level-bb-call   Never await BB data calls at module top level
 *
 * Usage:
 *   npx tsx scripts/check-blocks-rules.ts             # Check changed files vs origin/main (+ working tree)
 *   npx tsx scripts/check-blocks-rules.ts --all       # Check all eligible files in the repo
 *   npx tsx scripts/check-blocks-rules.ts --json      # Emit JSON diagnostics (for CI / Harbor evals)
 *   npx tsx scripts/check-blocks-rules.ts file1.ts    # Check specific files
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

export interface Diagnostic {
	ruleId: string;
	ruleName: string;
	file: string;
	line: number;
	column: number;
	message: string;
	why: string;
	fix: string;
}

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.git', '.bb-data', 'cdk.out', '.next']);

function isTestOrGenerated(relPath: string): boolean {
	return (
		relPath.endsWith('.test.ts') ||
		relPath.endsWith('.spec.ts') ||
		relPath.endsWith('.e2e.test.ts') ||
		relPath.endsWith('.d.ts') ||
		relPath.endsWith('/version.ts') ||
		relPath.includes('/test-support/') ||
		relPath.includes('/test-fixtures/')
	);
}

function getLineAndCol(sf: ts.SourceFile, pos: number): { line: number; column: number } {
	const { line, character } = sf.getLineAndCharacterOfPosition(pos);
	return { line: line + 1, column: character + 1 };
}

function parseTs(filePath: string, content: string): ts.SourceFile {
	return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/**
 * BB001: Compare public instance methods on exported classes in index.mock.ts
 * against the matching class in index.cdk.ts to ensure synthGuard() stubs exist.
 */
export function checkSynthGuardParity(mockPath: string, mockContent: string, cdkPath: string, cdkContent: string): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const mockSf = parseTs(mockPath, mockContent);
	const cdkSf = parseTs(cdkPath, cdkContent);

	const mockClasses = extractExportedClassMethods(mockSf);
	const cdkClasses = extractExportedClassMethods(cdkSf);

	for (const [className, mockMethods] of mockClasses) {
		const cdkMethods = cdkClasses.get(className);
		if (!cdkMethods) continue;

		for (const [methodName, mockNode] of mockMethods) {
			const cdkNode = cdkMethods.get(methodName);
			if (!cdkNode) {
				const { line, column } = getLineAndCol(cdkSf, cdkSf.getStart());
				diagnostics.push({
					ruleId: 'BB001',
					ruleName: 'missing-synth-guard',
					file: cdkPath,
					line,
					column,
					message: `Method \`${className}.${methodName}()\` exists in index.mock.ts but is missing in index.cdk.ts.`,
					why: 'Calling runtime methods during CDK synth must fail fast via synthGuard() instead of being undefined.',
					fix: `Add \`${methodName}(..._args: unknown[]): never { return synthGuard('${className}', '${methodName}'); }\` to \`${className}\` in ${cdkPath}.`,
				});
				continue;
			}

			const bodyText = cdkNode.body ? cdkNode.body.getText(cdkSf) : '';
			if (!bodyText.includes('synthGuard(')) {
				const { line, column } = getLineAndCol(cdkSf, cdkNode.getStart(cdkSf));
				diagnostics.push({
					ruleId: 'BB001',
					ruleName: 'missing-synth-guard',
					file: cdkPath,
					line,
					column,
					message: `Method \`${className}.${methodName}()\` in index.cdk.ts does not call \`synthGuard()\`.`,
					why: 'Runtime methods on the CDK construct must stub with synthGuard() so accidental synth-time calls fail clearly.',
					fix: `Replace the body of \`${methodName}\` with \`return synthGuard('${className}', '${methodName}');\` (or ignore if CDK-only).`,
				});
			}
			void mockNode;
		}
	}

	return diagnostics;
}

function extractExportedClassMethods(sf: ts.SourceFile): Map<string, Map<string, ts.MethodDeclaration>> {
	const result = new Map<string, Map<string, ts.MethodDeclaration>>();

	for (const stmt of sf.statements) {
		if (!ts.isClassDeclaration(stmt) || !stmt.name) continue;
		const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
		if (!isExported) continue;

		const methods = new Map<string, ts.MethodDeclaration>();
		for (const member of stmt.members) {
			if (!ts.isMethodDeclaration(member) || !member.name) continue;
			const isStatic = member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false;
			const isPrivate =
				member.modifiers?.some(
					(m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
				) ?? false;
			if (isStatic || isPrivate) continue;

			const name = member.name.getText(sf);
			if (name.startsWith('_')) continue;
			methods.set(name, member);
		}
		result.set(stmt.name.text, methods);
	}

	return result;
}

/**
 * Check a single TypeScript file for BB002-BB006 rules.
 */
export function checkFileRules(relPath: string, content: string): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const sf = parseTs(relPath, content);
	const isBbRuntime =
		relPath.startsWith('packages/bb-') &&
		relPath.includes('/src/') &&
		!relPath.endsWith('.cdk.ts') &&
		!relPath.includes('/src/cdk/') &&
		!relPath.endsWith('/errors.ts');
	const isCdkOrInfra = relPath.startsWith('packages/') && !relPath.startsWith('packages/core/') && !relPath.startsWith('packages/hosting/');
	const isAppEntry =
		((relPath.startsWith('test-apps/') && relPath.includes('/aws-blocks/')) ||
			relPath.startsWith('packages/create-blocks-app/templates/')) &&
		!relPath.endsWith('.cdk.ts') &&
		!relPath.includes('/scripts/');

	function visit(node: ts.Node): void {
		// BB002: throw new Error(...) in BB runtime/mock code
		if (isBbRuntime && ts.isThrowStatement(node) && node.expression && ts.isNewExpression(node.expression)) {
			const exprName = node.expression.expression.getText(sf);
			if (exprName === 'Error') {
				const { line, column } = getLineAndCol(sf, node.getStart(sf));
				diagnostics.push({
					ruleId: 'BB002',
					ruleName: 'unbranded-error-throw',
					file: relPath,
					line,
					column,
					message: 'Throwing raw `new Error(...)` in a Building Block.',
					why: 'Unbranded Error names collapse to a nameless 500 over RPC (AGENTS.md Core Rule #6).',
					fix: 'Use `throw blocksError(MyErrors.Code, message)` or `throw brandBlocksError(err)` from `@aws-blocks/core`.',
				});
			}
		}

		// BB003: new Error(..., { cause: ... }) or err.cause = ...
		if (ts.isNewExpression(node) && node.expression.getText(sf) === 'Error' && node.arguments && node.arguments.length >= 2) {
			const opts = node.arguments[1];
			if (ts.isObjectLiteralExpression(opts) && opts.properties.some((p) => p.name?.getText(sf) === 'cause')) {
				const { line, column } = getLineAndCol(sf, opts.getStart(sf));
				diagnostics.push({
					ruleId: 'BB003',
					ruleName: 'enumerable-error-cause',
					file: relPath,
					line,
					column,
					message: 'Passing `{ cause }` to `new Error()` creates an enumerable/serializable cause.',
					why: 'Attaching Error.cause leaks AWS SDK metadata ($metadata, ARNs) when serialized to clients (AGENTS.md Core Rule #5).',
					fix: 'Omit `{ cause }` or log the underlying error server-side without attaching it to the thrown Error.',
				});
			}
		}

		// BB004: handler.addEnvironment(...)
		if (isCdkOrInfra && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			if (node.expression.name.text === 'addEnvironment') {
				const { line, column } = getLineAndCol(sf, node.getStart(sf));
				diagnostics.push({
					ruleId: 'BB004',
					ruleName: 'no-handler-add-env',
					file: relPath,
					line,
					column,
					message: 'Calling `.addEnvironment()` directly on a Lambda handler.',
					why: 'Lambda environment variables have a ~4 KB limit; Building Blocks must inject config via registerConfig() (AGENTS.md Core Rule #3).',
					fix: 'Replace `.addEnvironment(key, value)` with `registerConfig(this, key, value)` from `@aws-blocks/core/cdk`.',
				});
			}
		}

		// BB005: new RawRoute(..., '/', ...)
		if (ts.isNewExpression(node) && node.expression.getText(sf) === 'RawRoute' && node.arguments && node.arguments.length >= 2) {
			for (const arg of node.arguments) {
				if (ts.isStringLiteral(arg) && arg.text === '/') {
					const { line, column } = getLineAndCol(sf, arg.getStart(sf));
					diagnostics.push({
						ruleId: 'BB005',
						ruleName: 'no-root-route',
						file: relPath,
						line,
						column,
						message: 'RawRoute registered at root path `"/"`.',
						why: 'API Gateway rejects or swallows all traffic into a single handler for root "/" routes (AGENTS.md Core Rule #12).',
						fix: 'Use a non-root path prefix such as `"/my-route"` or `"/api/..."`.',
					});
				}
			}
		}

		// BB006: Top-level await on BB calls in app entry files
		if (isAppEntry && ts.isAwaitExpression(node) && isTopLevel(node)) {
			const isDynamicImport =
				ts.isCallExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ImportKeyword;
			if (!isDynamicImport) {
				const { line, column } = getLineAndCol(sf, node.getStart(sf));
				diagnostics.push({
					ruleId: 'BB006',
					ruleName: 'no-module-level-bb-call',
					file: relPath,
					line,
					column,
					message: 'Top-level `await` in an AWS Blocks app entry file.',
					why: 'Module top-level code runs during CDK synth, where BB data methods throw via synthGuard() (AGENTS.md Core Rule #4).',
					fix: 'Move this `await` call inside an `ApiNamespace` method, `RawRoute` handler, or job/cron handler.',
				});
			}
		}

		ts.forEachChild(node, visit);
	}

	visit(sf);
	return diagnostics;
}

function isTopLevel(node: ts.Node): boolean {
	let cur: ts.Node | undefined = node.parent;
	while (cur) {
		if (
			ts.isFunctionDeclaration(cur) ||
			ts.isFunctionExpression(cur) ||
			ts.isArrowFunction(cur) ||
			ts.isMethodDeclaration(cur)
		) {
			return false;
		}
		cur = cur.parent;
	}
	return true;
}

function collectAllEligibleFiles(): string[] {
	const results: string[] = [];
	const roots = ['packages', 'test-apps'].map((d) => join(ROOT, d)).filter((d) => existsSync(d));

	function walk(dir: string): void {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (EXCLUDED_DIRS.has(entry.name)) continue;
				walk(full);
			} else if (entry.isFile() && entry.name.endsWith('.ts')) {
				const rel = relative(ROOT, full);
				if (!isTestOrGenerated(rel)) {
					results.push(rel);
				}
			}
		}
	}

	for (const r of roots) walk(r);
	return results.sort();
}

function getChangedFiles(): string[] {
	const files = new Set<string>();
	const gitCommands: string[][] = [
		['diff', '--name-only', '--diff-filter=ACMR', 'origin/main...HEAD'],
		['diff', '--name-only', '--diff-filter=ACMR'],
		['diff', '--name-only', '--cached', '--diff-filter=ACMR'],
	];

	for (const args of gitCommands) {
		try {
			const out = execFileSync('git', args, { cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
			for (const line of out.split('\n')) {
				const trimmed = line.trim();
				if (trimmed.endsWith('.ts') && existsSync(join(ROOT, trimmed)) && !isTestOrGenerated(trimmed)) {
					if (trimmed.startsWith('packages/') || trimmed.startsWith('test-apps/')) {
						files.add(trimmed);
					}
				}
			}
		} catch {
			// Ignore if origin/main is not available locally
		}
	}

	return [...files].sort();
}

function formatDiagnostic(d: Diagnostic): string {
	return [
		`❌ [${d.ruleId}] ${d.ruleName} — ${d.file}:${d.line}:${d.column}`,
		`   ${d.message}`,
		`   Why: ${d.why}`,
		`   Fix: ${d.fix}`,
	].join('\n');
}

function main(): void {
	const args = process.argv.slice(2);
	const useAll = args.includes('--all');
	const useJson = args.includes('--json');
	const explicitFiles = args.filter((a) => !a.startsWith('--'));

	const files = explicitFiles.length > 0 ? explicitFiles : useAll ? collectAllEligibleFiles() : getChangedFiles();

	const diagnostics: Diagnostic[] = [];
	const checkedCdkPairs = new Set<string>();

	for (const rel of files) {
		const abs = join(ROOT, rel);
		if (!existsSync(abs)) continue;
		const content = readFileSync(abs, 'utf-8');
		diagnostics.push(...checkFileRules(rel, content));

		// Trigger BB001 whenever either index.mock.ts or index.cdk.ts is in scope
		if (rel.startsWith('packages/bb-') && (rel.endsWith('/src/index.mock.ts') || rel.endsWith('/src/index.cdk.ts'))) {
			const srcDir = dirname(rel);
			if (!checkedCdkPairs.has(srcDir)) {
				checkedCdkPairs.add(srcDir);
				const mockRel = `${srcDir}/index.mock.ts`;
				const cdkRel = `${srcDir}/index.cdk.ts`;
				const mockAbs = join(ROOT, mockRel);
				const cdkAbs = join(ROOT, cdkRel);
				if (existsSync(mockAbs) && existsSync(cdkAbs)) {
					diagnostics.push(
						...checkSynthGuardParity(mockRel, readFileSync(mockAbs, 'utf-8'), cdkRel, readFileSync(cdkAbs, 'utf-8')),
					);
				}
			}
		}
	}

	if (useJson) {
		console.log(JSON.stringify({ checkedFiles: files.length, violations: diagnostics.length, diagnostics }, null, 2));
		process.exit(diagnostics.length > 0 ? 1 : 0);
	}

	if (diagnostics.length === 0) {
		console.log(`✓ AWS Blocks static rules passed (${files.length} file${files.length === 1 ? '' : 's'} checked).`);
		process.exit(0);
	}

	console.error(`\nFound ${diagnostics.length} AWS Blocks rule violation(s):\n`);
	for (const d of diagnostics) {
		console.error(formatDiagnostic(d));
		console.error('');
	}
	process.exit(1);
}

const isMain = process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
	main();
}
