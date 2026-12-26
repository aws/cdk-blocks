// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { blocksNodejsBundling } from '@aws-cdk-blocks/core/cdk';
import { type BuildOptions, buildSync } from 'esbuild';
import ts from 'typescript';

/**
 * Repo invariant: every Building Block package declares `sideEffects`, and the
 * declaration is true.
 *
 * `aws-cdk-blocks` re-exports every block. A bundler drops the ones an app does
 * not use only if their `package.json` says that importing them does nothing:
 *
 * - **Missing declaration**: every app's Lambda carries every block, its SDK
 *   clients, and `aws-xray-sdk-core`, which turns on an async hook at import.
 * - **Wrong declaration**: a module that works by being imported (a client
 *   middleware, the guard of a mock entry) disappears from the bundle without
 *   an error. Such a module must be listed in `sideEffects`.
 *
 * Run: node --test dist/bundle-side-effects.test.js
 */

const blocksDir = join(fileURLToPath(import.meta.url), '..', '..');
const repoRoot = join(blocksDir, '..', '..');
const nodeModules = join(repoRoot, 'node_modules');
// Inside the package, so a bundle resolves the external `@aws-sdk/*` packages.
const outDir = mkdtempSync(join(blocksDir, 'dist', 'bundle-side-effects-'));
after(() => rmSync(outDir, { recursive: true, force: true }));

interface Manifest {
	dependencies?: Record<string, string>;
	sideEffects?: string[];
}

const readManifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
const umbrella = readManifest(blocksDir);
const isBlock = (name: string): boolean => name.startsWith('@aws-cdk-blocks/bb-');
const shortName = (name: string): string => name.replace('@aws-cdk-blocks/', '');
const allBlocks = Object.keys(umbrella.dependencies ?? {}).filter(isBlock);

/** `name` and the block packages it depends on, transitively. */
function withDependencies(name: string, seen = new Set<string>()): Set<string> {
	if (seen.has(name)) return seen;
	seen.add(name);
	const { dependencies } = readManifest(realpathSync(join(nodeModules, name)));
	for (const dep of Object.keys(dependencies ?? {}).filter(isBlock)) withDependencies(dep, seen);
	return seen;
}

let bundleCount = 0;

/** Bundle `contents` (resolved as a file of this package) and return the output file and the modules in it. */
function bundle(contents: string, options: BuildOptions): { outfile: string; modules: string[] } {
	const outfile = join(outDir, `bundle-${bundleCount++}.cjs`);
	const { metafile } = buildSync({
		...options,
		stdin: { contents, resolveDir: blocksDir },
		// The metafile names each module relative to this directory.
		absWorkingDir: repoRoot,
		bundle: true,
		format: 'cjs',
		outfile,
		logLevel: 'silent',
		metafile: true,
	});
	const [output] = Object.values(metafile.outputs);
	return { outfile, modules: Object.keys(output.inputs) };
}

/** The esbuild options `LambdaCompute` gives its `NodejsFunction`, plus the ones `NodejsFunction` adds. */
function lambdaOptions(): BuildOptions {
	const { minify, banner, esbuildArgs } = blocksNodejsBundling({
		minify: true,
		esbuildArgs: { '--conditions': 'aws-runtime' },
	});
	const define: Record<string, string> = {};
	for (const [flag, value] of Object.entries(esbuildArgs ?? {})) {
		if (flag.startsWith('--define:')) define[flag.slice('--define:'.length)] = String(value);
	}
	return {
		platform: 'node',
		target: 'node24',
		external: ['@aws-sdk/*'],
		minify,
		banner: { js: banner ?? '' },
		conditions: [String(esbuildArgs?.['--conditions'])],
		define,
	};
}

/** Bundle an app's Lambda: `backend` is the source of its `cdk-blocks/index.ts`. */
function bundleLambda(backend: string, options: BuildOptions = {}): ReturnType<typeof bundle> {
	const backendFile = join(outDir, `backend-${bundleCount}.mjs`);
	writeFileSync(backendFile, backend);
	return bundle(
		`import { createLambdaHandler } from 'aws-cdk-blocks/lambda-handler';
		export const handler = createLambdaHandler(() => import(${JSON.stringify(backendFile)}));`,
		{ ...lambdaOptions(), ...options },
	);
}

/** Run `script` in a fresh Node process and parse the last line it prints. */
function run<T>(script: string, env: Record<string, string> = {}): T {
	const out = execFileSync(process.execPath, ['--input-type=commonjs', '-e', script], {
		cwd: outDir,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { PATH: process.env.PATH, CDK_DISABLE_CLI_TELEMETRY: '1', AWS_REGION: 'us-east-1', ...env },
	});
	return JSON.parse(out.trim().split('\n').pop() ?? 'null') as T;
}

const blocksIn = (modules: string[]): string[] =>
	[...new Set(modules.flatMap((m) => /^packages\/(bb-[^/]+)\//.exec(m)?.[1] ?? []))].sort();

/** Script that loads the Lambda bundle `outfile`, runs `before`, calls `method` over RPC and prints `report` as JSON. */
const invokeScript = (outfile: string, method: string, report: string, before = ''): string => `
	globalThis.__BLOCKS_CLIENT_MIDDLEWARE__ = [];
	const { handler } = require(${JSON.stringify(outfile)});
	const context = { awsRequestId: 'r', getRemainingTimeInMillis: () => 30000 };
	(async () => {
		${before}
		const res = await handler({ httpMethod: 'POST', path: '/cdk-blocks/api', requestContext: { stage: 'prod' },
			headers: { Host: 'api.example.com', 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: '${method}', params: [] }) }, context);
		const rpc = JSON.parse(res.body);
		console.log('\\n' + JSON.stringify(${report}));
		process.exit(0);
	})().catch((e) => { console.error(e); process.exit(1); });`;

describe('Lambda bundle: unused blocks', () => {
	const apps = [
		{
			name: 'an app without a block',
			uses: [],
			source: `
				import { ApiNamespace, Scope } from 'aws-cdk-blocks';
				export const api = new ApiNamespace(new Scope('app'), 'api', () => ({ async ping() { return 'pong'; } }));`,
		},
		{
			name: 'an app with one KVStore',
			uses: ['@aws-cdk-blocks/bb-kv-store'],
			source: `
				import { ApiNamespace, KVStore, Scope } from 'aws-cdk-blocks';
				const scope = new Scope('app');
				const store = new KVStore(scope, 'store');
				export const api = new ApiNamespace(scope, 'api', () => ({
					async ping() { return store ? 'pong' : null; },
				}));`,
		},
	];
	for (const { name, uses, source } of apps) {
		test(`${name} serves an RPC from a bundle with only the blocks it uses, and not the X-Ray SDK`, () => {
			assert.ok(allBlocks.length >= 19, `expected every block of aws-cdk-blocks, found ${allBlocks.length}`);
			// aws-cdk-blocks itself reads the version of bb-lambda-compute, the default compute.
			const used = new Set([
				'@aws-cdk-blocks/bb-lambda-compute',
				...uses.flatMap((u) => [...withDependencies(u)]),
			]);
			const { outfile, modules } = bundleLambda(source);
			assert.deepStrictEqual(
				blocksIn(modules),
				[...used].map(shortName).sort(),
				'a block the app does not use is in its Lambda bundle: declare `sideEffects` in the package.json of that block',
			);
			assert.deepStrictEqual(
				modules.filter((m) => /node_modules\/(aws-xray-sdk-core|cls-hooked)\//.test(m)),
				[],
			);
			// aws-cdk-blocks itself must not declare `sideEffects`: esbuild then skips the initialization behind
			// `aws-cdk-blocks/lambda-handler`, and every request fails (HTTP 502).
			assert.strictEqual(run<{ result: string }>(invokeScript(outfile, 'api.ping', 'rpc')).result, 'pong');
		});
	}
});

/** What the blocks of an app registered while its Lambda bundle loaded, and what an RPC then answered. */
interface Registered {
	eventHandlers: string[];
	clientMiddleware: string[];
	routes: string[];
	xrayNamespaces: string[];
	rpc: unknown;
}

describe('Lambda bundle: used blocks', () => {
	const source = `
		import {
			Agent, ApiNamespace, AppSetting, AsyncJob, Auth, Compute, CronJob, Dashboard, Database, EmailClient, FileBucket,
			KnowledgeBase, KVStore, Logger, Metrics, RawRoute, Realtime, Scope, Secret, Tracer,
		} from 'aws-cdk-blocks';
		const scope = new Scope('app');
		const ran = {};
		const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
		new KVStore(scope, 'store');
		new AppSetting(scope, 'setting', {});
		new Secret(scope, 'secret');
		new Logger(scope, 'logger');
		new Metrics(scope, 'metrics');
		new Compute(scope, 'compute', { type: 'serverless' });
		new Database(scope, 'db');
		new EmailClient(scope, 'mail', { fromAddress: 'app@example.com' });
		new KnowledgeBase(scope, 'kb', { source: './knowledge' });
		new Dashboard(scope, 'dashboard');
		new FileBucket(scope, 'files');
		new Realtime(scope, 'live', { namespaces: { chat: Realtime.namespace(schema) } });
		new AsyncJob(scope, 'job', { handler: async (payload) => { ran.job = payload; } });
		new CronJob(scope, 'cron', { schedule: 'rate(1 hour)', handler: async (event) => { ran.cron = event.jobName; } });
		new RawRoute(scope, 'hook', { path: '/hook', method: 'GET', handler: async () => {} });
		new Agent(scope, 'agent', { systemPrompt: 'x' });
		const auth = new Auth(scope, 'auth', {
			store: 'builtin',
			providers: { corp: { type: 'oidc', issuer: 'https://idp.example.com', clientId: 'c' } },
		});
		export const authApi = auth.createApi();
		const tracer = new Tracer(scope, 'tracer');
		export const api = new ApiNamespace(scope, 'api', () => ({
			async traced() { return await tracer.startSegment('work', async () => ran); },
		}));`;

	/** Load the bundle, send it one SQS record, one schedule event and one RPC, and report what is registered. */
	const probe = (outfile: string): Registered =>
		run<Registered>(
			invokeScript(
				outfile,
				'api.traced',
				`{
					eventHandlers: [...globalThis.__BLOCKS_LAMBDA_EVENT_HANDLERS__.keys()].sort(),
					clientMiddleware: [...globalThis.__BLOCKS_CLIENT_MIDDLEWARE__].sort(),
					routes: globalThis.__AWS_BLOCKS_RAW_ROUTE_REGISTRY_V1__.routes.map((r) => r.method + ' ' + r.path).sort(),
					xrayNamespaces: Object.keys(process.namespaces ?? {}),
					rpc: rpc.result ?? rpc,
				}`,
				`
				await handler({ Records: [{ eventSource: 'aws:sqs', eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:jobs',
					messageId: 'm', receiptHandle: 'h', body: JSON.stringify({ n: 1 }),
					attributes: { ApproximateReceiveCount: '1', SentTimestamp: '1767225600000' } }] }, context);
				await handler({ source: 'blocks.cronjob', jobName: 'stack-app-cron', scheduledTime: '2026-01-01T00:00:00Z' }, context);`,
			),
			{
				BLOCKS_STACK_NAME: 'stack',
				BLOCKS_QUEUE_URL_STACK_APP_JOB: 'https://sqs.us-east-1.amazonaws.com/123456789012/jobs',
			},
		);

	test('every block registers its event handlers, client middleware, routes and X-Ray hook', () => {
		const registered = probe(bundleLambda(source).outfile);
		assert.deepStrictEqual(registered.eventHandlers, [
			'aws:sqs:jobs',
			'blocks.cronjob:stack-app-cron',
			'blocks.websocket:stack-app-agent-rt',
			'blocks.websocket:stack-app-live',
		]);
		assert.deepStrictEqual(
			[...new Set(registered.clientMiddleware)],
			['@aws-cdk-blocks/bb-file-bucket/middleware', '@aws-cdk-blocks/bb-realtime/aws-middleware'],
		);
		for (const route of ['GET /hook', 'GET /cdk-blocks/dashboard', 'GET /cdk-blocks/auth/callback']) {
			assert.ok(registered.routes.includes(route), `${route} is not registered: ${registered.routes.join(', ')}`);
		}
		assert.deepStrictEqual(registered.xrayNamespaces, ['AWSXRay']);
		assert.deepStrictEqual(registered.rpc, { job: { n: 1 }, cron: 'stack-app-cron' });
		// ignoreAnnotations makes esbuild keep every imported module, whatever `sideEffects` says.
		assert.deepStrictEqual(registered, probe(bundleLambda(source, { ignoreAnnotations: true }).outfile));
	});
});

describe('browser bundle: client middleware', () => {
	// The generated `cdk-blocks/client.js` imports the middleware for its effect only.
	const cases = [
		{
			specifiers: ['@aws-cdk-blocks/bb-file-bucket/middleware', '@aws-cdk-blocks/bb-file-bucket/mock-middleware'],
			descriptor: { __blocks: 'file-bucket/download', url: 'https://files.example.com/a' },
			method: 'download',
		},
		{
			specifiers: ['@aws-cdk-blocks/bb-realtime/aws-middleware', '@aws-cdk-blocks/bb-realtime/mock-middleware'],
			descriptor: {
				__blocks: 'realtime/channel',
				channel: 'c',
				wsUrl: 'wss://ws.example.com',
				connectToken: 't',
				token: 't',
			},
			method: 'subscribe',
		},
	];
	for (const { specifiers, descriptor, method } of cases) {
		for (const specifier of specifiers) {
			test(`${shortName(specifier)} still hydrates a response`, () => {
				const { outfile } = bundle(
					`import { ApiNamespaceClient } from 'aws-cdk-blocks/client';
					import '${specifier}';
					export const api = ApiNamespaceClient('api', { url: 'https://api.example.com' });`,
					{ platform: 'browser', conditions: ['browser'], minify: true },
				);
				const hydrated = run<string>(`
					globalThis.fetch = async () => Response.json({ jsonrpc: '2.0', id: 1, result: ${JSON.stringify(descriptor)} });
					require(${JSON.stringify(outfile)}).api.get().then((r) => console.log(JSON.stringify(typeof r.${method})));`);
				assert.strictEqual(hydrated, 'function');
			});
		}
	}
});

describe('bundle without the aws-runtime condition', () => {
	// A bare import keeps a module only if `sideEffects` lists it. An app gets the same result from any import
	// that uses nothing the entry defines itself: every value of Logger, or `KVStoreErrors`.
	test('the mock entry of every block still refuses to load on deployed compute', () => {
		assert.ok(allBlocks.length >= 19, `expected every block of aws-cdk-blocks, found ${allBlocks.length}`);
		const files = allBlocks.map((name) => ({
			name: shortName(name),
			outfile: bundle(`import '${name}';`, {
				platform: 'node',
				external: ['@aws-sdk/*'],
				define: { 'import.meta.url': '"file:///bundle.js"' },
			}).outfile,
		}));
		const loaded = run<string[]>(
			`
			const loaded = [];
			for (const { name, outfile } of ${JSON.stringify(files)}) {
				try { require(outfile); loaded.push(name); }
				catch (e) { if (!/mock entry/.test(e.message)) loaded.push(name + ': ' + e.message); }
			}
			console.log(JSON.stringify(loaded));`,
			{ BLOCKS_CONFIG_BUCKET: 'bucket', BLOCKS_CONFIG_KEY: 'key' },
		);
		assert.deepStrictEqual(loaded, []);
	});
});

describe('Lambda bundle: a block value used by the handler file', () => {
	// The handler file loads the backend with `import()`, so esbuild initializes the modules they share on first use.
	for (const from of ['@aws-cdk-blocks/bb-database', 'aws-cdk-blocks']) {
		test(`the values bb-database re-exports are initialized when imported from ${from}`, () => {
			const backendFile = join(outDir, 'kysely-backend.mjs');
			writeFileSync(backendFile, "export { DatabaseDialect } from '@aws-cdk-blocks/bb-database/kysely';");
			const { outfile } = bundle(
				`import { DatabaseErrors, sql } from '${from}';
				const { UniqueConstraintViolation } = DatabaseErrors;
				export const used = [sql\`SELECT \${1}\`, UniqueConstraintViolation];
				export const backend = () => import(${JSON.stringify(backendFile)});`,
				lambdaOptions(),
			);
			const used = run<unknown[]>(`
				const { used, backend } = require(${JSON.stringify(outfile)});
				backend().then(() => { console.log(JSON.stringify(used)); process.exit(0); });`);
			assert.deepStrictEqual(used, [{ sql: 'SELECT $1', params: [1] }, 'UniqueConstraintViolationException']);
		});
	}
});

/** Built files that act when imported and are not in `sideEffects`, with the reason. A stale entry fails the test. */
const NOT_LISTED: Record<string, string> = {
	'bb-auth/dist/index.aws.js': 'registers the layer of its own `Auth` class, which only a user of `Auth` needs',
	'bb-auth/dist/idp-registration-lambda/index.js': 'the entry of its own Lambda; no module imports it',
	'bb-auth/dist/immutability-guard-lambda/index.js': 'the entry of its own Lambda; no module imports it',
	'bb-kv-store/dist/gsi-manager-lambda/index.js': 'the entry of its own Lambda; no module imports it',
	'bb-realtime/dist/ws-server.js': 'configures its own exported event bus',
	'bb-secret/dist/index.aws.js': 'adds `fromExisting` to its own `Secret` class',
};

describe('sideEffects lists', () => {
	const files = allBlocks.flatMap((name) => {
		const dir = realpathSync(join(nodeModules, name));
		const listed = new Set(
			(readManifest(dir).sideEffects ?? assert.fail(`${name} declares no sideEffects`)).map((f) => join(dir, f)),
		);
		return readdirSync(join(dir, 'dist'), { recursive: true, encoding: 'utf-8' })
			.filter((f) => f.endsWith('.js') && !/test\.js$|^(test-support|e2e|__fixtures__)\//.test(f))
			.map((f) => join(dir, 'dist', f))
			.map((path) => ({ path, name: relative(join(repoRoot, 'packages'), path), listed: listed.has(path) }));
	});
	const statementsOf = (path: string): readonly ts.Statement[] =>
		ts.createSourceFile(path, readFileSync(path, 'utf-8'), ts.ScriptTarget.Latest, true).statements;

	const isAssignment = (kind: ts.SyntaxKind): boolean =>
		kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

	/** Whether `statement` calls or assigns something when its module is imported. */
	function acts(statement: ts.Statement): boolean {
		if (ts.isImportDeclaration(statement)) return !statement.importClause;
		if (ts.isDeclarationStatement(statement) || ts.isVariableStatement(statement)) return false;
		let found = false;
		const visit = (node: ts.Node): void => {
			if (ts.isFunctionLike(node)) return;
			found ||=
				ts.isCallExpression(node) ||
				ts.isAwaitExpression(node) ||
				(ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind));
			ts.forEachChild(node, visit);
		};
		visit(statement);
		return found;
	}

	test('every built file that acts when imported is listed', () => {
		assert.ok(files.length >= 300, `expected the built files of every block, found ${files.length}`);
		const unlisted = files.filter((f) => !f.listed && statementsOf(f.path).some(acts)).map((f) => f.name);
		assert.deepStrictEqual(
			unlisted.sort(),
			Object.keys(NOT_LISTED).sort(),
			'a bundler drops the import of an unlisted file: add it to `sideEffects` in the package.json of its block, or to NOT_LISTED with the reason',
		);
	});

	test('no unlisted file uses `export *`', () => {
		// esbuild can skip initializing the module behind it (see the bb-database test above).
		const stars = files.filter(
			(f) => !f.listed && statementsOf(f.path).some((s) => ts.isExportDeclaration(s) && !s.exportClause),
		);
		assert.deepStrictEqual(
			stars.map((f) => f.name),
			[],
		);
	});
});
