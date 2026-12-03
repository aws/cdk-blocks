// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Rules for a package's API.md, the API Extractor report of its public
// surface. Each rule takes the report text, so it runs on inline strings.

const LOCAL_IMPORT = /^import .* from '\.\/.*$/;
const SDK_IMPORT = /(?:from |import\()['"]((?:@aws-sdk|@smithy)\/[^'"]+)['"]/;
const DECLARATION = /^export (?:declare )?(?:abstract )?(?:class|interface) (\w+)/;
const GET_METHOD = /^ {4}(?:static )?(?:abstract )?get(?:<.*>)?\(/;
const WARNING_TOKENS = ['ae-forgotten-export'];

/**
 * `get` methods that do not answer `null`, keyed `package:Type.get`, each with
 * the reason a caller never sees a missing item.
 */
export const GET_EXCEPTIONS: Readonly<Record<string, string>> = {
	'bb-app-setting:AppSetting.get':
		'the CDK layer creates the parameter with its initial value, so it is missing only when deleted out-of-band, which throws ParameterNotFound',
	'bb-auth:AppSettingRef.get': 'structural type of AppSetting, whose get() never answers null',
};

function depthChange(line: string): number {
	let depth = 0;
	for (const char of line) {
		if ('([{'.includes(char)) depth++;
		else if (')]}'.includes(char)) depth--;
	}
	return depth;
}

function returnType(signature: string): string {
	let depth = 0;
	for (let i = signature.indexOf('('); i < signature.length; i++) {
		if ('([{'.includes(signature[i])) depth++;
		else if (')]}'.includes(signature[i]) && --depth === 0) {
			return signature
				.slice(i + 1)
				.replace(/^\s*:\s*/, '')
				.replace(/;\s*$/, '')
				.trim();
		}
	}
	return '';
}

function answersNull(type: string): boolean {
	const promised = /^Promise<(.*)>$/s.exec(type)?.[1];
	if (promised === undefined) return false;
	const members: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < promised.length; i++) {
		if ('([{<'.includes(promised[i])) depth++;
		else if (')]}'.includes(promised[i]) || (promised[i] === '>' && promised[i - 1] !== '=')) depth--;
		else if (promised[i] === '|' && depth === 0) {
			members.push(promised.slice(start, i));
			start = i + 1;
		}
	}
	members.push(promised.slice(start));
	return members.some((member) => member.trim() === 'null');
}

function getMethods(lines: string[]): { owner: string; line: number; signature: string }[] {
	const methods = [];
	let owner: string | undefined;
	for (let i = 0; i < lines.length; i++) {
		const declared = DECLARATION.exec(lines[i])?.[1];
		if (declared) owner = declared;
		else if (lines[i].startsWith('}')) owner = undefined;
		else if (owner && GET_METHOD.test(lines[i])) {
			const line = i + 1;
			let signature = lines[i].trim();
			for (let depth = depthChange(lines[i]); depth > 0 && i + 1 < lines.length; ) {
				i++;
				depth += depthChange(lines[i]);
				signature += ` ${lines[i].trim()}`;
			}
			methods.push({ owner, line, signature });
		}
	}
	return methods;
}

function getProblems(label: string, pkg: string, lines: string[], exceptions: Readonly<Record<string, string>>) {
	const problems: string[] = [];
	const used = new Set<string>();
	for (const { owner, line, signature } of getMethods(lines)) {
		if (answersNull(returnType(signature))) continue;
		const key = `${pkg}:${owner}.get`;
		if (key in exceptions) {
			used.add(key);
			continue;
		}
		problems.push(
			`${label}:${line}: ${owner}.get returns ${returnType(signature) || 'nothing'} — a read that finds nothing answers null, so callers need no try/catch for a missing item. ` +
				`Return Promise<… | null> and throw only for a violated precondition, then run 'npm run update:api'. ` +
				`If a missing item is impossible here, add '${key}' with the reason to GET_EXCEPTIONS in scripts/api-report-rules.ts.`,
		);
	}
	if (/\/API\.md$/.test(label)) {
		for (const key of Object.keys(exceptions)) {
			if (key.startsWith(`${pkg}:`) && !used.has(key)) {
				problems.push(
					`${label}: GET_EXCEPTIONS entry '${key}' is stale — the report has no such get(), or it now answers null. Delete the entry from scripts/api-report-rules.ts.`,
				);
			}
		}
	}
	return problems;
}

/**
 * Every rule violation in one API report, each naming the place and the fix.
 * `label` is the report's repo-relative path, e.g. `packages/bb-kv-store/API.md`.
 */
export function apiReportProblems(
	label: string,
	content: string,
	getExceptions: Readonly<Record<string, string>> = GET_EXCEPTIONS,
): string[] {
	const lines = content.split('\n');
	const problems: string[] = [];
	const pkg = /^packages\/(bb-[^/]+)\//.exec(label)?.[1];
	lines.forEach((text, i) => {
		if (LOCAL_IMPORT.test(text)) {
			problems.push(
				`${label}:${i + 1}: forbidden local import ${text.trim()} — a public signature uses a type the package does not export. ` +
					`Export that type from the package entry point, then run 'npm run update:api'.`,
			);
		}
		const sdkModule = pkg && SDK_IMPORT.exec(text)?.[1];
		if (sdkModule) {
			problems.push(
				`${label}:${i + 1}: public surface imports from '${sdkModule}' — an AWS SDK type in a public signature couples every app to an SDK version and is absent in the browser. ` +
					`Declare the shape the block needs as its own type in packages/${pkg}/src/types.ts and use that in the signature, then run 'npm run update:api'.`,
			);
		}
	});
	if (pkg) problems.push(...getProblems(label, pkg, lines, getExceptions));
	return problems;
}

/**
 * GET_EXCEPTIONS entries whose package has no `API.md` among `labels`, which
 * `apiReportProblems` cannot see because it is never called for that package.
 */
export function exceptionsWithoutReport(
	labels: readonly string[],
	getExceptions: Readonly<Record<string, string>> = GET_EXCEPTIONS,
): string[] {
	return Object.keys(getExceptions)
		.filter((key) => !labels.includes(`packages/${key.split(':')[0]}/API.md`))
		.map(
			(key) =>
				`GET_EXCEPTIONS entry '${key}' is stale — packages/${key.split(':')[0]}/API.md does not exist. Delete the entry from scripts/api-report-rules.ts.`,
		);
}

/** Non-blocking findings in one API report. */
export function apiReportWarnings(label: string, content: string): string[] {
	return WARNING_TOKENS.filter((token) => content.includes(token)).map(
		(token) => `Found warning token [${token}] in ${label}`,
	);
}
