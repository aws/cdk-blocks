// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Regression guard: a Building Block is registered everywhere the repo needs it.
 *
 * A new `packages/bb-*` directory builds and tests on its own while being absent
 * from the npm workspaces (never built in CI), the umbrella package (apps cannot
 * import it from `aws-cdk-blocks`), or the comprehensive test app (never deployed
 * by the e2e suite). Nothing fails for a missing registration, so each one is
 * checked here per block. Blocks that skip a rule by design are listed in
 * {@link EXCLUDED} with a reason; an entry that no longer applies fails.
 *
 * Run: node --test dist/block-registration.test.js
 */
import assert from 'node:assert';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

type Rule =
	| 'packageName'
	| 'docsShipped'
	| 'workspace'
	| 'umbrellaDependency'
	| 'umbrellaReexport'
	| 'comprehensiveDependency'
	| 'comprehensiveUsage'
	| 'typesOnly';

const VIA_COMPUTE =
	'A compute backing that apps select through `Compute` (bb-compute), which the umbrella re-exports and the comprehensive app constructs.';

/** The one place a block may skip a rule. Every entry says why. */
const EXCLUDED: Record<string, Partial<Record<Rule, string>>> = {
	'bb-compute': {
		comprehensiveDependency: 'The comprehensive app imports `Compute` from the umbrella `aws-cdk-blocks`, not from this package.',
	},
	'bb-lambda-compute': {
		umbrellaReexport: VIA_COMPUTE,
		comprehensiveDependency: VIA_COMPUTE,
		comprehensiveUsage: VIA_COMPUTE,
	},
	'bb-container-compute': {
		umbrellaReexport: VIA_COMPUTE,
		comprehensiveDependency: VIA_COMPUTE,
		comprehensiveUsage: VIA_COMPUTE,
	},
	'bb-dashboard': {
		comprehensiveUsage:
			'Not constructed in the comprehensive app yet; its DESIGN.md lists the e2e cases to add. Covered by its own synth tests.',
	},
};

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');
const UMBRELLA_MANIFEST = 'packages/blocks/package.json';
const UMBRELLA_ENTRIES = ['packages/blocks/src/index.ts', 'packages/blocks/src/index.cdk.ts'];
const COMPREHENSIVE_MANIFEST = 'test-apps/comprehensive/package.json';
const COMPREHENSIVE_BACKEND = 'test-apps/comprehensive/cdk-blocks/index.ts';

type Manifest = { name?: string; files?: string[]; workspaces?: string[]; dependencies?: Record<string, string> };

function readManifest(file: string): Manifest {
	return JSON.parse(readFileSync(join(repoRoot, file), 'utf-8'));
}

function parse(file: string): ts.SourceFile {
	return ts.createSourceFile(file, readFileSync(join(repoRoot, file), 'utf-8'), ts.ScriptTarget.ES2022, true);
}

function moduleOf(statement: ts.ImportDeclaration | ts.ExportDeclaration): string | undefined {
	const specifier = statement.moduleSpecifier;
	return specifier && ts.isStringLiteral(specifier) ? specifier.text : undefined;
}

/** For each umbrella entry, the value names it re-exports, mapped to the package they come from. */
const umbrellaReexports = UMBRELLA_ENTRIES.map((file) => {
	const names = new Map<string, string>();
	const packages = new Set<string>();
	for (const statement of parse(file).statements) {
		if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
		const from = moduleOf(statement);
		if (!from) continue;
		packages.add(from);
		if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
			for (const element of statement.exportClause.elements) {
				if (!element.isTypeOnly) names.set(element.name.text, from);
			}
		}
	}
	return { file, names, packages };
});

/** Packages whose export is constructed with `new` in the comprehensive backend, directly or through the umbrella. */
function constructedPackages(): Set<string> {
	const source = parse(COMPREHENSIVE_BACKEND);
	const packageOfLocal = new Map<string, string>();
	for (const statement of source.statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const from = moduleOf(statement);
		const bindings = statement.importClause?.namedBindings;
		if (!from || !bindings || !ts.isNamedImports(bindings)) continue;
		for (const element of bindings.elements) {
			const imported = (element.propertyName ?? element.name).text;
			const pkg = from === 'aws-cdk-blocks' ? umbrellaReexports[0].names.get(imported) : from;
			if (pkg) packageOfLocal.set(element.name.text, pkg);
		}
	}
	const constructed = new Set<string>();
	const visit = (node: ts.Node) => {
		if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
			const pkg = packageOfLocal.get(node.expression.text);
			if (pkg) constructed.add(pkg);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return constructed;
}

/** Whether `statement` is erased by the compiler: a type declaration, or a type-only import/export. */
function isTypeOnlyStatement(statement: ts.Statement): boolean {
	if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return true;
	if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) {
		return true;
	}
	if (ts.isImportDeclaration(statement)) {
		const clause = statement.importClause;
		if (!clause) return false;
		if (clause.isTypeOnly) return true;
		const bindings = clause.namedBindings;
		return !clause.name && !!bindings && ts.isNamedImports(bindings) && bindings.elements.every((e) => e.isTypeOnly);
	}
	if (ts.isExportDeclaration(statement)) {
		if (statement.isTypeOnly) return true;
		const clause = statement.exportClause;
		return !!clause && ts.isNamedExports(clause) && clause.elements.every((e) => e.isTypeOnly);
	}
	return false;
}

const blocks = readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
	.filter((d) => d.isDirectory() && d.name.startsWith('bb-'))
	.map((d) => d.name)
	.sort();
const workspaces = readManifest('package.json').workspaces ?? [];
const umbrellaDependencies = readManifest(UMBRELLA_MANIFEST).dependencies ?? {};
const comprehensiveDependencies = readManifest(COMPREHENSIVE_MANIFEST).dependencies ?? {};
const constructed = constructedPackages();

/** The rules `block` currently violates, ignoring {@link EXCLUDED}. Each message names the file to edit. */
function violations(block: string): Partial<Record<Rule, string>> {
	const dir = `packages/${block}`;
	const manifestFile = `${dir}/package.json`;
	const manifest = readManifest(manifestFile);
	const name = `@aws-cdk-blocks/${block}`;
	const out: Partial<Record<Rule, string>> = {};

	if (manifest.name !== name) {
		out.packageName = `${manifestFile}: "name" is ${JSON.stringify(manifest.name)}; set it to "${name}" (the scope plus the directory name).`;
	}

	const docs = ['README.md', 'DESIGN.md'].flatMap((doc) => [
		...(existsSync(join(repoRoot, dir, doc)) ? [] : [`create ${dir}/${doc}`]),
		...(manifest.files?.includes(doc) ? [] : [`add "${doc}" to "files" in ${manifestFile}`]),
	]);
	if (docs.length > 0) {
		out.docsShipped = `${block} must ship README.md and DESIGN.md in its npm package (agents read them from node_modules): ${docs.join('; ')}.`;
	}

	if (!workspaces.includes(dir)) {
		out.workspace = `package.json (repo root): "workspaces" does not list "${dir}", so npm neither links nor builds it. Add it before "packages/blocks".`;
	}

	if (!(name in umbrellaDependencies)) {
		out.umbrellaDependency = `${UMBRELLA_MANIFEST}: "dependencies" does not list "${name}", so installing aws-cdk-blocks does not install the block. Add it with the block's current version range.`;
	}

	const notReexported = umbrellaReexports.filter(({ packages }) => !packages.has(name)).map(({ file }) => file);
	if (notReexported.length > 0) {
		out.umbrellaReexport = `${notReexported.join(' and ')}: no \`export { … } from '${name}'\`, so apps cannot import the block from aws-cdk-blocks. Re-export its class, its \`*Errors\` constant and its types there.`;
	}

	if (!(name in comprehensiveDependencies)) {
		out.comprehensiveDependency = `${COMPREHENSIVE_MANIFEST}: "dependencies" does not list "${name}". Add it so the comprehensive test app can import the block.`;
	}

	if (!constructed.has(name)) {
		out.comprehensiveUsage = `${COMPREHENSIVE_BACKEND}: no \`new <Class>(...)\` of a class from "${name}", so no e2e test deploys the block. Import its class there (from "${name}" or "aws-cdk-blocks"), construct it, and expose it through an API the e2e tests call.`;
	}

	const typesFile = `${dir}/src/types.ts`;
	if (existsSync(join(repoRoot, typesFile))) {
		const source = parse(typesFile);
		const runtime = source.statements
			.filter((statement) => !isTypeOnlyStatement(statement))
			.map((statement) => {
				const line = source.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
				return `${typesFile}:${line}  ${statement.getText().split('\n')[0]}`;
			});
		if (runtime.length > 0) {
			out.typesOnly =
				`${typesFile} must contain only types, because every entry (mock, aws, cdk, browser) imports it and a runtime statement would ship in all four:\n    ${runtime.join('\n    ')}\n` +
				`    Move each statement to another file in ${dir}/src (constants.ts, errors.ts) and use \`import type\` / \`export type\` in types.ts.`;
		}
	}

	return out;
}

test('block-registration discovery sanity check', () => {
	assert.ok(blocks.length >= 19, `Expected ≥19 bb-* packages, found ${blocks.length}`);
	assert.ok(constructed.has('@aws-cdk-blocks/bb-kv-store'), `no \`new KVStore(...)\` found in ${COMPREHENSIVE_BACKEND}`);
	for (const { file, packages } of umbrellaReexports) {
		assert.ok(packages.has('@aws-cdk-blocks/bb-kv-store'), `no re-export of bb-kv-store found in ${file}`);
	}
});

for (const block of blocks) {
	test(`${block} is registered`, () => {
		const found = violations(block);
		const excluded = EXCLUDED[block] ?? {};
		const unexpected = (Object.keys(found) as Rule[]).filter((rule) => !excluded[rule]).map((rule) => found[rule]);
		assert.deepStrictEqual(
			unexpected,
			[],
			`${unexpected.join('\n')}\n\nIf the block skips a rule by design, add it to EXCLUDED in ` +
				'packages/blocks/src/block-registration.test.ts with the reason.',
		);
	});
}

test('every EXCLUDED entry is still needed and has a reason', () => {
	const stale: string[] = [];
	for (const [block, rules] of Object.entries(EXCLUDED)) {
		if (!blocks.includes(block)) {
			stale.push(`${block}: no packages/${block} directory`);
			continue;
		}
		const found = violations(block);
		for (const [rule, reason] of Object.entries(rules) as [Rule, string][]) {
			if (!reason.trim()) stale.push(`${block}.${rule}: empty reason`);
			if (!found[rule]) stale.push(`${block}.${rule}: the block now meets this rule`);
		}
	}
	assert.deepStrictEqual(
		stale,
		[],
		`Remove these entries from EXCLUDED in packages/blocks/src/block-registration.test.ts:\n  ${stale.join('\n  ')}`,
	);
});
