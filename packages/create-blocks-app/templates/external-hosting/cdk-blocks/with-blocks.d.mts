import type { NextConfig } from 'next';

type Phase = string;
type ConfigFunction = (phase: Phase, context: { defaultConfig: NextConfig }) => NextConfig | Promise<NextConfig>;

export interface WithBlocksOptions {
  /**
   * Serve the CDK Blocks API on the site's origin through a rewrite of
   * /cdk-blocks/* (default true). The browser then calls /cdk-blocks/api and
   * the Auth session cookie is first-party. With false, the browser calls the
   * API URL directly, which needs `session: { crossDomain: true }` on Auth.
   */
  sameOrigin?: boolean;
}

/** Path of the CDK Blocks RPC endpoint. */
export declare const RPC_PATH: string;
/** Path prefix of every CDK Blocks HTTP route. */
export declare const ROUTE_PREFIX: string;
/** The rewrite target for a CDK Blocks API URL (the URL minus /cdk-blocks/api), or undefined. */
export declare function apiRewriteBase(apiUrl: string | undefined): string | undefined;

/**
 * Next.js config plugin for AWS CDK Blocks on AWS Amplify.
 *
 * With a deployed API URL in BLOCKS_API_URL, rewrites /cdk-blocks/* to the
 * API so the browser stays on the site's origin, gives server code the
 * absolute URL, and pins the Turbopack workspace root to this project. Wrap
 * your config's default export:
 *
 * ```ts
 * import { withBlocks } from 'cdk-blocks/next';
 * export default withBlocks({ /* your next config *\/ });
 * ```
 */
export declare function withBlocks(nextConfig?: NextConfig | ConfigFunction, options?: WithBlocksOptions): ConfigFunction;
