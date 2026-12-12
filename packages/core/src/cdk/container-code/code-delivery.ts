// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * How a container-based compute gets the backend's code without a local image
 * build: the backend is bundled at synth (`bundle.ts`), each bundle is uploaded
 * as its own S3 asset, and a stock Node image runs a small dependency-free
 * bootstrap (`bootstrap.mjs`) that fetches the bundles with the compute's role
 * and starts them.
 *
 * Shared through `@aws-cdk-blocks/core/cdk/internal` by every compute that runs
 * this way (the ECS `ContainerCompute` and the EKS compute), so they bundle,
 * upload and boot the same code the same way.
 *
 * @internal
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import type { IGrantable } from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';
import { bundleContainerAsset } from './bundle.js';

/** File name of the bootstrap inside the boot directory (it runs itself from there). */
const BOOTSTRAP_FILE = 'bootstrap.mjs';

/**
 * Co-bundle the app backend + `runContainer()` into an S3 **code asset** dir
 * (NOT a Docker build context), `<cdk.out>/container-<fullId>`. Returns
 * undefined when the backend module path can't be discovered (isolated unit
 * tests) — the caller then skips provisioning. See {@link bundleContainerAsset}.
 *
 * @internal
 */
export function bundleBackendCode(scope: Construct, fullId: string): string | undefined {
	const stack = (globalThis as { CURRENT_BLOCKS_STACK?: { backendModulePath?: string } }).CURRENT_BLOCKS_STACK;
	const backendModulePath = stack?.backendModulePath;
	if (!backendModulePath) return undefined;
	const outDir = join(
		cdk.App.of(scope)?.outdir ?? cdk.Stack.of(scope).node.tryGetContext('cdk.out') ?? '.cdk-container',
		`container-${fullId}`,
	);
	mkdirSync(outDir, { recursive: true });
	return bundleContainerAsset(backendModulePath, outDir);
}

/**
 * Upload the bundles in `assetDir` as S3 assets under `scope` (`CodeMain`,
 * `CodeWorker`, `CodePackageJson`), let `grantee` read them, and return the
 * environment variables that tell `bootstrap.mjs` where to fetch them from.
 *
 * Each file is its own asset: a directory asset is archived into one `.zip`, and
 * the stock Node image has no zip reader, so the dependency-free bootstrap could
 * not extract it. Regular-file assets are keyed individually (`<hash>.js`), so
 * the bootstrap can GET each one directly. CDK asset hashing re-uploads on change.
 *
 * @internal
 */
export function uploadCodeAssets(scope: Construct, assetDir: string, grantee: IGrantable): Record<string, string> {
	const mainAsset = new s3assets.Asset(scope, 'CodeMain', { path: join(assetDir, 'main.js') });
	const workerAsset = new s3assets.Asset(scope, 'CodeWorker', { path: join(assetDir, 'worker.js') });
	const pkgAsset = new s3assets.Asset(scope, 'CodePackageJson', { path: join(assetDir, 'package.json') });
	mainAsset.grantRead(grantee);
	workerAsset.grantRead(grantee);
	pkgAsset.grantRead(grantee);
	return {
		// Same bucket for all three; the files are individually keyed S3 assets.
		BLOCKS_CODE_BUCKET: mainAsset.s3BucketName,
		BLOCKS_CODE_MAIN_KEY: mainAsset.s3ObjectKey,
		BLOCKS_CODE_WORKER_KEY: workerAsset.s3ObjectKey,
		BLOCKS_CODE_PKG_KEY: pkgAsset.s3ObjectKey,
	};
}

/**
 * Build the `node -e` program string the container runs as its command override.
 *
 * The container's own code (`main.js`/`worker.js`) lives in S3 and is fetched
 * at boot — but the fetcher itself (`bootstrap.mjs`) can't be fetched the same
 * way without a chicken-and-egg. So we inline the committed `bootstrap.mjs`
 * verbatim: write it to `<appDir>/bootstrap.mjs` and import it. The script then
 * reads `BLOCKS_CODE_BUCKET`/`BLOCKS_CODE_PREFIX`, downloads the bundles with
 * the compute's role, and execs the parent. No extra S3 round-trip for the
 * booter, and nothing baked into the image.
 *
 * @param assetDir - the synth-time asset dir containing `bootstrap.mjs`.
 * @param appDir - the in-container boot directory (writable by the container
 *   user): the default image's non-root dir, or `/app` for a custom image.
 * @internal
 */
export function bootstrapLauncher(assetDir: string, appDir: string): string {
	const bootstrapSource = readFileSync(join(assetDir, BOOTSTRAP_FILE), 'utf8');
	const b64 = Buffer.from(bootstrapSource, 'utf8').toString('base64');
	// Write the ESM bootstrap to disk, then import() it (node -e runs CJS, so we
	// can't inline ESM syntax directly — import() of a file works from CJS).
	const bootstrapPath = `${appDir}/${BOOTSTRAP_FILE}`;
	return [
		'const {writeFileSync,mkdirSync}=require("node:fs");',
		`mkdirSync(${JSON.stringify(appDir)},{recursive:true});`,
		`writeFileSync(${JSON.stringify(bootstrapPath)},Buffer.from(${JSON.stringify(b64)},"base64"));`,
		`import(${JSON.stringify(bootstrapPath)}).catch(e=>{console.error(e);process.exit(1);});`,
	].join('');
}
