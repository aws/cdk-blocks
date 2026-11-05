// The backend hash: one SHA-256 over the backend source in cdk-blocks/ and
// the CDK Blocks package versions in package-lock.json. `npm run deploy` stores it
// on the platform environment as BLOCKS_BACKEND_HASH; withBlocks() recomputes it
// during the platform build and compares (see ./with-blocks.mjs). Plain Node, so
// both the deploy script and next.config can load it.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** The platform variable `npm run deploy` stores the hash in. */
export const BACKEND_HASH_VAR = 'BLOCKS_BACKEND_HASH';

/**
 * Files and folders under cdk-blocks/ that are not the deployed backend:
 * generated files, the deploy scripts, the frontend helpers, and the Auth
 * baselines (written at synth, so a laptop deploy would change them).
 */
const IGNORED = new Set([
  'node_modules',
  'dist',
  'cdk.out',
  'scripts',
  'baselines',
  'client.js',
  'blocks.spec.json',
  'backend-hash.mjs',
  'backend-hash.d.mts',
  'with-blocks.mjs',
  'with-blocks.d.mts',
  'sign-in.mjs',
  'sign-in.d.mts',
]);

function backendFiles(dir, rel = '') {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !IGNORED.has(e.name) && !e.name.startsWith('.') && !e.name.endsWith('.tsbuildinfo'))
    .flatMap((e) => {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) return backendFiles(path.join(dir, e.name), relPath);
      return e.isFile() ? [relPath] : [];
    });
}

/** The CDK Blocks packages: the aws-cdk-blocks umbrella and its scoped packages. */
const BLOCKS_PACKAGE = /^(?:aws-cdk-blocks|@aws-cdk-blocks\/[^/]+)$/;
const INSTALL_DIR = 'node_modules/';

/** `name@version integrity` for every CDK Blocks package in the lockfile. */
function lockedBlocksPackages(projectRoot) {
  const lockPath = path.join(projectRoot, 'package-lock.json');
  if (!existsSync(lockPath)) return [];
  const packages = JSON.parse(readFileSync(lockPath, 'utf-8')).packages ?? {};
  const nameOf = (key) => (key.includes(INSTALL_DIR) ? key.slice(key.lastIndexOf(INSTALL_DIR) + INSTALL_DIR.length) : '');
  return Object.entries(packages)
    .filter(([key]) => BLOCKS_PACKAGE.test(nameOf(key)))
    .map(([key, p]) => `${nameOf(key)}@${p.version} ${p.integrity ?? ''}`)
    .sort();
}

/** Hex SHA-256 of the backend, first 16 characters. Line endings are normalized. */
export function backendHash(projectRoot = process.cwd()) {
  const dir = path.join(projectRoot, 'cdk-blocks');
  const hash = createHash('sha256');
  for (const file of backendFiles(dir).sort()) {
    const text = readFileSync(path.join(dir, file), 'utf-8').replace(/\r\n/g, '\n');
    hash.update(`file ${file}\0${text}\0`);
  }
  for (const line of lockedBlocksPackages(projectRoot)) hash.update(`lock ${line}\0`);
  return hash.digest('hex').slice(0, 16);
}

/**
 * What `npm run deploy` stores as BLOCKS_BACKEND_HASH: the backend hash, then
 * a digest of the API URL and the platform environment it was deployed for.
 * The build check recomputes it from the variables the build sees, so a build
 * that mixes one environment's URL with another's hash (an exported variable
 * next to a downloaded .env, for example) fails like a changed backend.
 */
export function deployedHash(sourceHash, apiUrl, platformEnv) {
  const binding = createHash('sha256').update(`${apiUrl ?? ''}\0${platformEnv ?? ''}`).digest('hex').slice(0, 8);
  return `${sourceHash}-${binding}`;
}
