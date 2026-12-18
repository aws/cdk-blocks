// withBlocks(): Next.js config plugin for AWS CDK Blocks on AWS Amplify.
//
// The `cdk-blocks` workspace package already routes frontend imports to the
// generated RPC client via conditional exports (see ./package.json), no
// bundler aliasing is needed. What Next.js cannot do on its own:
//
//   - serve the CDK Blocks API on the site's own origin. Amplify builds and
//     hosts the frontend, so the API URL must be known at build time. The
//     stack's ManagedHosting construct sets BLOCKS_API_URL on the Amplify
//     environment before it deploys the site, and Amplify passes its
//     variables to the build. withBlocks() then adds a rewrite of
//     /cdk-blocks/* to that API, so the browser calls /cdk-blocks/api on the
//     site: no CORS, and the Auth session cookie is first-party. Server code
//     (server components, route handlers) calls the API at the absolute URL.
//     Realtime WebSockets connect to the API directly; the rewrite only
//     carries HTTP. Under CDK Blocks Hosting the build sees an unresolved CDK
//     token instead, which is skipped: Hosting serves the API on the same origin.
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
      // basePath: false: the browser calls /cdk-blocks/... from the origin's root, also in an app with a basePath.
      [{ source: `${ROUTE_PREFIX}/:path*`, destination: `${base}${ROUTE_PREFIX}/:path*`, basePath: false }],
      nextConfig.rewrites,
    ),
    turbopack,
  };
}

/**
 * Wraps a Next.js config (an object, or a phase function) and returns a phase
 * function, so a config that is itself a phase function keeps working.
 */
export function withBlocks(nextConfig = {}, { sameOrigin = true } = {}) {
  return async (phase, context) => {
    const config = typeof nextConfig === 'function' ? await nextConfig(phase, context) : nextConfig;
    const root = config.turbopack?.root ?? path.resolve('.');
    return blocksConfig(config, root, { sameOrigin });
  };
}
