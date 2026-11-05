import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IConstruct } from 'constructs';

// Platform-only wiring for the CDK Blocks API stack. The frontend is hosted on the platform.
// Browsers reach the API through the site's /cdk-blocks/* rewrite (see
// with-blocks.mjs), so they need no CORS, but the rewrite forwards the
// browser's Origin header and the API still checks it: the platform origins
// below are the API's Origin allowlist. Keep them. A stack with no patterns
// accepts a cross-origin POST to the sign-in exchange and sign-out routes
// from any site. With `withBlocks(config, { sameOrigin: false })` they are
// the CORS allowlist again.
// FileBucket presigned URLs still go to S3 directly, so the buckets keep
// their own CORS origins (applyPlatformBucketCors below).
//
import { APP_DOMAIN, CONFIG_FILES } from './platform-constants.mjs';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse JSONC: drop comments and trailing commas outside strings, then
 * JSON.parse. Enough for the platform config file.
 */
function parseJsonc(src: string): unknown {
  let out = '';
  let comma = ''; // a comma held back until we know it isn't trailing
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      if (close < 0) throw new Error('unterminated /* comment');
      i = close + 1;
    } else if (/\s/.test(c)) {
      out += c;
    } else if (c === ',') {
      out += comma;
      comma = ',';
    } else {
      if (c !== '}' && c !== ']') out += comma;
      comma = '';
      if (c === '"') {
        let j = i + 1;
        while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
        out += src.slice(i, j + 1);
        i = j;
      } else {
        out += c;
      }
    }
  }
  return JSON.parse(out + comma);
}

/** The platform app name: top-level `name` in the platform config file. */
export function readPlatformAppName(projectRoot: string): string | undefined {
  for (const file of CONFIG_FILES) {
    const path = join(projectRoot, file);
    if (!existsSync(path)) continue;
    const parsed = parseJsonc(readFileSync(path, 'utf-8'));
    const name = typeof parsed === 'object' && parsed !== null ? (parsed as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? name : undefined;
  }
  return undefined;
}

/** Set by `npm run deploy`: the app's host on the platform domain, from the platform CLI. */
export const APP_HOST_VAR = 'BLOCKS_PLATFORM_APP_HOST';

/**
 * The labels in `https://<label>--<app host>` the platform issues: a deployment
 * id (10 lowercase letters or digits, e.g. n5cm1o5a4d) and an environment's
 * leader, `<env>-<4 letters or digits>` (e.g. preview-csw5). The production
 * leader has no label: `https://<app host>`. Each label is its own pattern with
 * the environment name spelled out, because core refuses nested quantifiers in
 * an origin pattern.
 *
 * A label never contains `--`, so for an app host `x--a` none of its prefixed
 * URLs (e.g. preview-csw5--x--a) match app host `a`. The platform does accept
 * app names that contain `--`, so the bare URL `https://x--a.<platform domain>`
 * of another app matches app host `a` when `x` has a label shape.
 */
export const DEPLOYMENT_LABEL = '[a-z0-9]{10}';
export const leaderLabel = (env: string) => `${escapeRegExp(env)}-[a-z0-9]{4}`;

/** The platform environments a stack's site can be served from, by default. */
export const DEFAULT_ENVS = ['production', 'preview'];

const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The app's host on the platform domain, e.g. `my-app-a1b2c3.<platform domain>`.
 * `npm run deploy` reads it from the platform CLI (`domain list`) and passes it
 * in BLOCKS_PLATFORM_APP_HOST. Without it (a sandbox, or an app whose site has
 * never deployed) there is none: the host is the platform's to issue, and a
 * guess from the app name would allow, and send sign-in callbacks to, a host
 * the app may not own.
 */
export function platformAppHost(_projectRoot?: string): string | undefined {
  const fromEnv = process.env[APP_HOST_VAR];
  if (fromEnv) {
    const label = fromEnv.endsWith(`.${APP_DOMAIN}`) ? fromEnv.slice(0, -(APP_DOMAIN.length + 1)) : '';
    if (!HOST.test(label)) throw new Error(`${APP_HOST_VAR} must be a host on ${APP_DOMAIN}, e.g. my-app.${APP_DOMAIN} (got ${fromEnv})`);
    return fromEnv;
  }
  return undefined;
}

/** Origin patterns (CORS and the API's Origin check) for every platform URL of one app host. */
export function platformOriginPatterns(appHost: string, envs: string[] = DEFAULT_ENVS): string[] {
  const host = escapeRegExp(appHost);
  return [`^https://${host}$`, `^https://${DEPLOYMENT_LABEL}--${host}$`, ...envs.map((env) => `^https://${leaderLabel(env)}--${host}$`)];
}

/** Comma-separated CORS patterns from the build environment. */
function envOrigins(): string[] {
  return (process.env.BLOCKS_EXTRA_CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** `extraCorsOrigins` from .cdk-blocks/config.json: extra patterns committed with the app. */
function configOrigins(projectRoot: string): string[] {
  const path = join(projectRoot, '.cdk-blocks', 'config.json');
  if (!existsSync(path)) return [];
  const list = JSON.parse(readFileSync(path, 'utf-8')).extraCorsOrigins;
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
}

/**
 * CORS origin patterns (regular expressions matched against the request
 * Origin) for the platform site:
 *   - every platform URL of this app in the given environments (see
 *     platformOriginPatterns), from the app's host (see platformAppHost), so
 *     every deploy keeps them;
 *   - `extraCorsOrigins` in .cdk-blocks/config.json (custom domains, for example),
 *     also kept by every deploy;
 *   - BLOCKS_EXTRA_CORS_ORIGINS, comma-separated patterns. `npm run deploy`
 *     sets it to the env's active custom domains, read from the platform CLI on
 *     every deploy (see ./scripts/platform-deploy.ts).
 */
export function platformAllowedOrigins(projectRoot: string, envs: string[] = DEFAULT_ENVS): string[] {
  const host = platformAppHost(projectRoot);
  const derived = host ? platformOriginPatterns(host, envs) : [];
  const committed = configOrigins(projectRoot);
  const fromEnv = envOrigins();
  const all = [...new Set([...derived, ...committed, ...fromEnv])];
  // An empty list turns the API's Origin check off. Before the platform has
  // issued the site's URL (a first deploy) there is nothing to allow yet, so
  // the list holds one origin no browser sends: browser calls are refused
  // until the next `npm run deploy` adds the site's URL.
  return all.length ? all : [NO_SITE_ORIGIN];
}

/** An Origin pattern that matches no real site (`.invalid` is reserved), so the Origin check stays on. */
export const NO_SITE_ORIGIN = '^https://no-site-url-yet\\.invalid$';

/**
 * S3 CORS origins for the platform site, for FileBucket uploads and downloads
 * from the browser (presigned URLs on the bucket's own host). S3 allows one
 * `*` per origin and no regular expressions, so this is the wildcard form of
 * platformOriginPatterns: the production URL and every labelled URL of the app.
 * S3's `*` also matches a `-` inside the label; the presigned URL still
 * authorizes each request, CORS only lets the page read the response.
 * Sandbox stacks also allow localhost, like the API's sandbox preset.
 * Custom domains: add them as your own `corsRules` on the FileBucket
 * (S3 rules are exact origins, so they are not taken from the CLI here).
 */
export function platformBucketOrigins(projectRoot: string, opts: { sandbox?: boolean } = {}): string[] {
  const host = platformAppHost(projectRoot);
  const site = host ? [`https://${host}`, `https://*--${host}`] : [];
  const local = opts.sandbox ? ['http://localhost:*', 'http://127.0.0.1:*'] : [];
  return [...site, ...local];
}

/** The CORS rule added to each FileBucket. Methods are the s3.HttpMethods values. */
export function platformBucketCorsRule(origins: string[]) {
  return {
    allowedOrigins: origins,
    allowedMethods: ['GET', 'PUT', 'HEAD'],
    allowedHeaders: ['*'],
    exposedHeaders: ['ETag'],
    maxAge: 3000,
  };
}

/**
 * Adds the platform origins to the CORS rules of every FileBucket in the stack
 * (the bucket a FileBucket creates, not an existing bucket it wraps). Rules
 * the app sets with `corsRules` stay; this adds one more. Returns how many
 * buckets got the rule.
 */
export function applyPlatformBucketCors(root: IConstruct, projectRoot: string, opts: { sandbox?: boolean } = {}): number {
  const origins = platformBucketOrigins(projectRoot, opts);
  if (origins.length === 0) return 0;
  let count = 0;
  for (const c of root.node.findAll()) {
    const parent = c.node.scope as { bucket?: unknown } | undefined;
    const bucket = c as unknown as { addCorsRule?: (rule: unknown) => void };
    if (c.node.id !== 'bucket' || parent?.bucket !== c || typeof bucket.addCorsRule !== 'function') continue;
    bucket.addCorsRule(platformBucketCorsRule(origins));
    count++;
  }
  return count;
}

/** `https://host[:port]` with nothing after it, or undefined. */
export function asHttpsOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value.replace(/\/$/, '') ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** `publicOrigin` from .cdk-blocks/config.json: the site's main origin, committed with the app. */
function configPublicOrigin(projectRoot: string): string | undefined {
  const path = join(projectRoot, '.cdk-blocks', 'config.json');
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, 'utf-8')).publicOrigin;
  if (value === undefined) return undefined;
  const origin = typeof value === 'string' ? asHttpsOrigin(value) : undefined;
  if (!origin) throw new Error(`"publicOrigin" in .cdk-blocks/config.json must be an https origin with no path, e.g. https://www.example.com (got ${JSON.stringify(value)})`);
  return origin;
}

/**
 * The public origin of the site this stack serves. Auth builds the federated
 * sign-in callback (`<origin>/cdk-blocks/auth/callback`) on it, because
 * behind the site's /cdk-blocks/* rewrite the API only sees its own host.
 *
 * In order:
 *   1. BLOCKS_PUBLIC_ORIGIN, which `npm run deploy` sets to the environment's
 *      custom domain, else its main URL;
 *   2. for the production stack only, `publicOrigin` in .cdk-blocks/config.json
 *      (it names the production site, so a preview or sandbox stack never
 *      sends its federated sign-in there).
 */
export function platformPublicOrigin(projectRoot: string, { production }: { production: boolean }): string | undefined {
  const fromEnv = process.env.BLOCKS_PUBLIC_ORIGIN;
  if (!fromEnv) return production ? configPublicOrigin(projectRoot) : undefined;
  const origin = asHttpsOrigin(fromEnv);
  if (!origin) throw new Error(`BLOCKS_PUBLIC_ORIGIN must be an https origin with no path, e.g. https://my-app.${APP_DOMAIN} (got ${fromEnv})`);
  return origin;
}

/**
 * Sets BLOCKS_PUBLIC_ORIGIN on every Lambda function of the stack, next to the
 * config value. The functions load the stack config once per container, so a
 * deploy that changes only the config (step 1 run again after the site's
 * first deploy) would leave warm functions on the old origin and send
 * federated sign-in back to the API's own host. An environment change makes
 * the deploy replace them. Returns how many functions got it.
 */
export function pinPublicOriginOnFunctions(root: IConstruct, origin: string): number {
  let count = 0;
  for (const c of root.node.findAll()) {
    const fn = c as unknown as { addEnvironment?: (key: string, value: string) => unknown; runtime?: unknown; functionArn?: unknown };
    if (typeof fn.addEnvironment !== 'function' || fn.runtime === undefined || fn.functionArn === undefined) continue;
    fn.addEnvironment('BLOCKS_PUBLIC_ORIGIN', origin);
    count++;
  }
  return count;
}
