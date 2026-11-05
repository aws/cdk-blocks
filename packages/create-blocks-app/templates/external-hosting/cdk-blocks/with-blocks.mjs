// withBlocks(): Next.js config plugin for AWS CDK Blocks on the platform.
//
// The `cdk-blocks` workspace package already routes frontend imports to the
// generated RPC client via conditional exports (see ./package.json), no
// bundler aliasing is needed. What Next.js cannot do on its own:
//
//   - serve the CDK Blocks API on the site's own origin. On the platform, the platform
//     hosts the frontend, so nothing injects the API URL at runtime
//     and it must be known at build time. `npm run deploy` deploys
//     the CDK Blocks stack and sets BLOCKS_API_URL as a variable on the platform
//     environment (the platform CLI's `var set`); the platform passes its variables to the
//     build, so the next the platform CLI's `deploy` picks it up here. withBlocks()
//     then adds a rewrite of /cdk-blocks/* to that API, so the browser calls
//     /cdk-blocks/api on the site: no CORS, and the Auth session cookie is
//     first-party. Server code (server components, route handlers) calls the
//     API at the absolute URL. Realtime WebSockets connect to the API
//     directly; the rewrite only carries HTTP. Elsewhere, set
//     BLOCKS_API_URL (or NEXT_PUBLIC_BLOCKS_API_URL) in the build environment
//     yourself. Under CDK Blocks Hosting the build sees an unresolved CDK token
//     instead, which is skipped: Hosting serves the API on the same origin.
//   - check, in a production build, that the backend this site calls is the
//     one in this commit. `npm run deploy` stores a hash of cdk-blocks/ on the
//     platform environment as BLOCKS_BACKEND_HASH; the build recomputes it. A
//     build with no BLOCKS_API_URL, or a hash that differs (a git push with a
//     backend change and no `npm run deploy`), fails, so the platform keeps serving
//     the previous deployment. BLOCKS_BACKEND_CHECK=fail|warn picks what a
//     problem does; the default is fail on the platform production environment
//     and warn on the others (a missing BLOCKS_API_URL always fails unless
//     set to warn).
//   - pin the Turbopack workspace root to this project. Without it, a stray
//     lockfile in a parent directory (e.g. $HOME) makes Next.js infer the
//     wrong root and warn on every dev/build.
//
// Usage (next.config.ts):
//   import { withBlocks } from 'cdk-blocks/next';
//   export default withBlocks({ /* your next config */ });
//
// To have the browser call the API URL directly instead (cross-origin, needs
// `session: { crossDomain: true }` on Auth): withBlocks(config, { sameOrigin: false }).
import path from 'node:path';
import { BACKEND_HASH_VAR, backendHash, deployedHash } from './backend-hash.mjs';
import { PLATFORM_CLI_COMMAND } from './platform-constants.mjs';

/** The Region for a printed command: the build's AWS Region, else a placeholder. */
const regionOf = (env) => env.AWS_REGION || env.AWS_DEFAULT_REGION || '<region>';

/** Next.js's phase for `next build` (next/constants PHASE_PRODUCTION_BUILD). */
export const PHASE_PRODUCTION_BUILD = 'phase-production-build';
/** Picks what a failed build check does: `fail` or `warn`. */
export const CHECK_VAR = 'BLOCKS_BACKEND_CHECK';
/** Set by `npm run deploy`: the platform environment the variables are for. */
export const PLATFORM_ENV_VAR = 'BLOCKS_PLATFORM_ENV';
/** Optional: the platform environment a CI build will be deployed to; the build check compares it. */
export const EXPECT_ENV_VAR = 'BLOCKS_EXPECT_ENV';
const PRODUCTION_ENV = 'production';

const isToken = (value) => value.includes('${Token[');

/** Path of the CDK Blocks RPC endpoint, the tail of every CDK Blocks API URL. */
export const RPC_PATH = '/cdk-blocks/api';
/** Path prefix of every CDK Blocks HTTP route (RPC, auth, raw routes). */
export const ROUTE_PREFIX = '/cdk-blocks';

/**
 * The base the /cdk-blocks/* rewrite points at: the API URL without its
 * trailing /cdk-blocks/api, so an API Gateway stage stays in the path
 * (https://<id>.execute-api.<region>.amazonaws.com/prod). Undefined when the
 * URL is missing, a CDK token, relative, or not a CDK Blocks API URL.
 */
export function apiRewriteBase(apiUrl) {
  if (!apiUrl || isToken(apiUrl)) return undefined;
  let url;
  try {
    url = new URL(apiUrl);
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.search || url.hash) return undefined;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith(RPC_PATH)) return undefined;
  return url.origin + pathname.slice(0, -RPC_PATH.length);
}

/** Put our rewrites in front of the app's own, whatever shape those take. */
function mergeRewrites(ours, userRewrites) {
  return async () => {
    const user = userRewrites ? await userRewrites() : [];
    if (Array.isArray(user)) return { beforeFiles: ours, afterFiles: user, fallback: [] };
    return { ...user, beforeFiles: [...ours, ...(user.beforeFiles ?? [])] };
  };
}

/** The build check's mode from the environment: `fail` or `warn`. */
export function checkMode(env = process.env) {
  const value = env[CHECK_VAR];
  if (value === 'fail' || value === 'warn') return value;
  if (value) throw new Error(`[withBlocks] ${CHECK_VAR} must be "fail" or "warn" (got ${JSON.stringify(value)}).`);
  return env[PLATFORM_ENV_VAR] === PRODUCTION_ENV ? 'fail' : 'warn';
}

/**
 * The build check. Returns undefined when the backend matches, else
 * `{ mode, message }`. A missing API URL is `fail` unless the mode is set to
 * `warn` explicitly, because a site built without it calls nothing.
 */
export function backendCheck({ env = process.env, root = path.resolve('.'), hash = backendHash } = {}) {
  const apiUrl = env.BLOCKS_API_URL || env.NEXT_PUBLIC_BLOCKS_API_URL;
  if (apiUrl && isToken(apiUrl)) return undefined; // CDK Blocks Hosting: built inside the stack deploy.
  // A CI build can name the environment it deploys to (BLOCKS_EXPECT_ENV), so a
  // .env downloaded for another one fails instead of building silently.
  const expectEnv = env[EXPECT_ENV_VAR];
  if (expectEnv && env[PLATFORM_ENV_VAR] !== expectEnv) {
    return {
      mode: 'fail',
      noOverride: true,
      message: `${EXPECT_ENV_VAR} is ${expectEnv}, but the build has the variables of ${PLATFORM_ENV_VAR}=${env[PLATFORM_ENV_VAR] ?? 'unset'}. Download the variables of ${expectEnv} (\`${PLATFORM_CLI_COMMAND} var download --env ${expectEnv} --region ${regionOf(env)}\`).`,
    };
  }
  const mode = checkMode(env);
  if (!apiUrl) {
    return {
      mode: env[CHECK_VAR] === 'warn' ? 'warn' : 'fail',
      message:
        'BLOCKS_API_URL is not set, so this site would call no backend. Run `npm run deploy` for this environment first. ' +
        `Building outside the platform (for a prebuilt deploy)? Write the environment's variables to .env first: \`${PLATFORM_CLI_COMMAND} var download --env <env> --region ${regionOf(env)}\`, with the same <env> as the deploy.`,
    };
  }
  const expected = env[BACKEND_HASH_VAR];
  if (!expected) {
    return { mode, message: `${BACKEND_HASH_VAR} is not set, so the backend can't be checked. Run \`npm run deploy\` to record it.` };
  }
  // The stored hash is the source hash bound to the URL and environment step 1
  // set it with (see deployedHash), so both halves are checked here.
  const source = hash(root);
  const actual = deployedHash(source, apiUrl, env[PLATFORM_ENV_VAR]);
  if (actual !== expected) {
    const sourceMatches = expected.split('-')[0] === source;
    return {
      mode,
      message: sourceMatches
        ? `BLOCKS_API_URL (${apiUrl}) or ${PLATFORM_ENV_VAR} (${env[PLATFORM_ENV_VAR] ?? 'unset'}) is not what \`npm run deploy\` set with this ${BACKEND_HASH_VAR}. Use one environment's variables for the whole build.`
        : `The backend changed since it was deployed; run \`npm run deploy\` (cdk-blocks/ hashes to ${source}, the deployed backend to ${expected.split('-')[0]}).`,
    };
  }
  return undefined;
}

/** Runs the check: throws in `fail` mode, warns in `warn` mode. */
export function enforceBackendCheck(options) {
  const problem = backendCheck(options);
  const env = options?.env ?? process.env;
  const apiUrl = env.BLOCKS_API_URL || env.NEXT_PUBLIC_BLOCKS_API_URL;
  if (apiUrl && !isToken(apiUrl)) {
    const line = `[withBlocks] Building for ${PLATFORM_ENV_VAR}=${env[PLATFORM_ENV_VAR] ?? 'unset'} against ${apiUrl}`;
    // Easy to miss in a log; a prebuilt deploy can't tell which environment it will go to.
    if (env[PLATFORM_ENV_VAR] === PRODUCTION_ENV) console.log(line);
    else console.warn(line);
  }
  if (!problem) return;
  const text = `[withBlocks] ${problem.message}`;
  if (problem.mode === 'fail') {
    throw new Error(problem.noOverride ? text : `${text}\nSet ${CHECK_VAR}=warn on the platform environment to build anyway.`);
  }
  console.warn(text);
}

/** The config withBlocks() returns: the API URL, the rewrite and the Turbopack root. */
function blocksConfig(nextConfig, root, { sameOrigin }) {
  const apiUrl = process.env.BLOCKS_API_URL || process.env.NEXT_PUBLIC_BLOCKS_API_URL;
  const turbopack = { ...nextConfig.turbopack, root };
  const base = sameOrigin ? apiRewriteBase(apiUrl) : undefined;
  if (!base) {
    // Only inline a concrete URL. Under the CDK Blocks Hosting construct the build
    // sees an unresolved CDK token here; leaving the key out lets the browser
    // use the same-origin config and the SSR function read its runtime env var.
    if (sameOrigin && apiUrl && !isToken(apiUrl) && !apiUrl.startsWith('/')) {
      console.warn(`[withBlocks] BLOCKS_API_URL does not end in ${RPC_PATH}, so no same-origin rewrite; the browser calls it directly: ${apiUrl}`);
    }
    const inline = apiUrl && !isToken(apiUrl);
    return { ...nextConfig, env: { ...nextConfig.env, ...(inline ? { BLOCKS_API_URL: apiUrl } : {}) }, turbopack };
  }
  // Same origin. Next's `env` would inline one value into every bundle, so the
  // two halves use different keys that the CDK Blocks client reads in order:
  //   server bundles: BLOCKS_API_URL = the absolute API URL (defineServer);
  //   browser bundle: BLOCKS_API_URL stays unset, so the RPC client falls
  //   through to BLOCKS_CONFIG = { apiUrl: '/cdk-blocks/api' }, a same-origin path.
  return {
    ...nextConfig,
    compiler: {
      ...nextConfig.compiler,
      define: { ...nextConfig.compiler?.define, 'process.env.BLOCKS_CONFIG': JSON.stringify({ apiUrl: RPC_PATH }) },
      defineServer: { ...nextConfig.compiler?.defineServer, 'process.env.BLOCKS_API_URL': apiUrl },
    },
    rewrites: mergeRewrites(
      [{ source: `${ROUTE_PREFIX}/:path*`, destination: `${base}${ROUTE_PREFIX}/:path*` }],
      nextConfig.rewrites,
    ),
    turbopack,
  };
}

/**
 * Wraps a Next.js config (an object, or a phase function) and returns a phase
 * function, so the build check runs only for `next build`.
 */
export function withBlocks(nextConfig = {}, { sameOrigin = true } = {}) {
  return async (phase, context) => {
    const config = typeof nextConfig === 'function' ? await nextConfig(phase, context) : nextConfig;
    const root = config.turbopack?.root ?? path.resolve('.');
    if (phase === PHASE_PRODUCTION_BUILD) enforceBackendCheck({ root });
    return blocksConfig(config, root, { sameOrigin });
  };
}
