// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The serving logic shared by the asset-proxy Lambdas of the ALB door
 * (`alb_asset_proxy.ts`) and the API Gateway doors (`apigw_asset_proxy.ts`);
 * each wraps it in its own event / response envelope.
 *
 * `blocksServe(uri, headers, qs)` answers one request path the way the CloudFront
 * door does, with the app's rules matched by the edge router's own code (see
 * `proxy_rules.ts`):
 *
 *   1. the first matching redirect → its status and `Location`, with the query
 *      string of the request (no origin read);
 *   2. percent-decode the path (as S3 does behind the CloudFront door; a dot
 *      segment, an encoded slash or backslash, a control character or a
 *      malformed escape is a 400), strip the basePath / assetPrefix, resolve
 *      the directory index or the single-page-app fallback, read
 *      `builds/<buildId>/<path>` from the private bucket, and serve it with
 *      its Content-Type, its stored Cache-Control (a default only when it has
 *      none) and its validators (`ETag`, `Last-Modified`);
 *   3. a conditional request (`If-None-Match`, `If-Modified-Since`) the object
 *      still matches → a body-less 304, with the same header rules as the 200;
 *   4. a compressible file (text, JSON, JavaScript, SVG, …) of 1 KiB or more
 *      is gzipped when the client accepts it (`Vary: accept-encoding`; the
 *      validator becomes weak), so it travels — and fits the door's response
 *      limit — compressed, as on CloudFront;
 *   5. a single byte range (`Range: bytes=0-9`, `bytes=500-`, `bytes=-500`) is
 *      read from S3 as that range and answered `206` with `Content-Range`
 *      (never gzipped, the validator stays strong). A range longer than
 *      `maxRangeBytes` (what fits the door's response limit), an open-ended
 *      `bytes=0-` included, is shortened to it: the `Content-Range` reports the
 *      bytes sent and the client asks for the rest. A range no byte satisfies
 *      (past the end, `bytes=-0`, any range of an empty file) is a `416` with
 *      `Content-Range: bytes *\/<size>`; several ranges or a malformed one get
 *      the whole file (`200`), as RFC 9110 allows. An `If-Range` that names
 *      another version (a different strong ETag, a weak one, or another date)
 *      gets the whole file instead of a `206` or a `416`. Every file response
 *      carries `Accept-Ranges: bytes`. A file the door can't carry whole, gzipped
 *      or not, is a logged, plain `500` for GET and HEAD alike (the REST API's
 *      metadata-only HEAD still reports the stored size), so the client doesn't
 *      get the gateway's bare 502; its byte ranges still work;
 *   6. a missing file under a route with a server fallback, like any method but
 *      GET and HEAD there → the server function, with the door's own event;
 *      any other missing file → 404, with the app's not-found page when it has one;
 *      any other S3 failure → 500, with the app's server-error page (each page
 *      is read once per Lambda instance — the prefix is fixed per build);
 *   7. every matching header rule is applied to a successful (non-error,
 *      non-redirect) response, a 304 included, as a CloudFront viewer-response
 *      function is;
 *   8. every response carries the baseline security headers the CloudFront
 *      door's policy adds (`Strict-Transport-Security: max-age=31536000`,
 *      `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`,
 *      `Referrer-Policy: strict-origin-when-cross-origin`); an app header rule
 *      of the same name wins. (Responses a door routes straight to the server
 *      or the backend don't pass the proxy.)
 *
 * It reads only the current build's prefix: a tab opened before a deploy that
 * lazily loads a chunk of the previous build gets a 404 (the CloudFront door's
 * skew protection does not apply here).
 *
 * Emitted as INLINE Lambda code: it uses only `@aws-sdk/client-s3`,
 * `@aws-sdk/client-lambda` and `node:zlib`, which the Node.js Lambda runtime provides.
 *
 * @internal Framework-only.
 */
import { Duration } from 'aws-cdk-lib';
import { Function as LambdaFunction, type IFunction } from 'aws-cdk-lib/aws-lambda';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import type { RouteEntry } from '../plan/types.js';
import { maxBodyBytes } from './proxy_limits.js';
import { type ProxyRules, proxyRulesJs } from './proxy_rules.js';

/** `value` without its trailing slashes (a linear scan; a `/\/+$/` regex backtracks on a long slash run). */
export const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
};

/**
 * The environment an asset-proxy function reads: the bucket (`ASSET_BUCKET`)
 * and the build's key prefix (`ASSET_KEY_PREFIX`). Set it on the function
 * that runs `generateAlbAssetProxyCode` / `generateApiGwAssetProxyCode`, and
 * grant it read access to the bucket (`assets.bucket.grantRead(fn)`).
 *
 * @example
 * const proxy = new Function(scope, 'Assets', {
 *   runtime: Runtime.NODEJS_22_X,
 *   handler: 'index.handler',
 *   code: Code.fromInline(generateApiGwAssetProxyCode({ spaFallback: app.spaFallback, redirects: app.redirects })),
 *   environment: assetProxyEnvironment(origins.assets),
 * });
 * origins.assets.bucket.grantRead(proxy);
 *
 * @param assets the assets origin (`input.origins.assets`): its bucket and build prefix.
 * @returns the environment variables.
 */
export const assetProxyEnvironment = (assets: { readonly bucket: IBucket; readonly prefix: string }): Record<string, string> => ({
  ASSET_BUCKET: assets.bucket.bucketName,
  ASSET_KEY_PREFIX: trimTrailingSlashes(assets.prefix),
});

/**
 * Content types the asset proxies gzip for a client that accepts it (and the
 * synth size check measures compressed): text, JSON, JavaScript, XML, SVG,
 * web manifests.
 */
const COMPRESSIBLE_TYPE_RE = /^(text\/|image\/svg\+xml|application\/(json|javascript|xml|manifest\+json|[\w.+-]*\+(json|xml))\b)/i;

/** Files smaller than this are served uncompressed (gzip would not pay for its header). */
const MIN_COMPRESS_BYTES = 1024;

/** Options of the asset-proxy generators. */
export type AssetProxyOptions = ProxyRules & {
  /** basePath / assetPrefix to strip from the URL before the lookup. @default '' */
  stripPrefix?: string;
  /** Serve `index.html` for an unknown extensionless path (single-page app) vs a real 404. */
  spaFallback?: boolean;
  /**
   * The app's error pages, as object keys under the build prefix (e.g.
   * `404.html`): `notFound` is served (status 404) for a missing file,
   * `serverError` (status 500) when S3 fails.
   */
  errorPages?: { notFound?: string; serverError?: string };
  /**
   * Answer the framework image endpoints (`/_next/image?url=…`, Nuxt
   * `/_ipx/<modifiers>/<src>`, Astro `/_image?href=…`) when the deploy has no
   * image function: a local source is served as stored (unoptimized); a remote
   * source is redirected (302) to itself when its host is in `hosts`, else
   * 404. The proxy never fetches a remote URL, so it can't be used to reach
   * internal endpoints. Only the API Gateway door's proxy reads the request
   * query, so only it answers these.
   *
   * `pathPrefixes` are the path-form (IPX-style, `<prefix>/<modifiers>/<src>`)
   * endpoints, basePath-relative: `/_ipx` by default, plus a custom
   * `runtimeConfig.ipx.baseURL`.
   */
  imageFallback?: { hosts: readonly string[]; pathPrefixes?: readonly string[] };
  /**
   * The most bytes one ranged (206) response carries. A longer range (an
   * open-ended `bytes=0-`, as a browser's first media request is) is
   * shortened to this, so it fits the door's response limit; the
   * `Content-Range` reports the bytes sent and the client asks for the rest.
   * @default what fits the door's response limit: about 704 KiB for the ALB proxy, 4.4 MiB for the API Gateway one
   */
  maxRangeBytes?: number;
  /**
   * The app's static routes, when some have a server fallback: under those, the
   * proxy relays a URL without a file, and every method but GET and HEAD, to
   * the function named by the `SERVER_FUNCTION` environment variable (see
   * {@link grantServerRelay}).
   */
  staticRoutes?: readonly RouteEntry[];
};

/**
 * Let an asset proxy relay to the server the requests its static routes have no
 * file for: the function's name, the right to invoke it, and the time to wait
 * for it. No-op without a route that has a fallback.
 *
 * @internal Framework-only.
 */
export const grantServerRelay = (proxy: LambdaFunction, server: IFunction | undefined, routes: readonly RouteEntry[]): void => {
  if (!server || !routes.some((r) => r.fallback)) return;
  proxy.addEnvironment('SERVER_FUNCTION', server.functionName);
  server.grantInvoke(proxy);
};

/** The proxy's timeout: its own S3 reads, plus the server's time when it relays to it. */
export const assetProxyTimeout = (server: IFunction | undefined, routes: readonly RouteEntry[]): Duration => {
  const own = 15;
  if (!server || !routes.some((r) => r.fallback)) return Duration.seconds(own);
  const serverTimeout = server instanceof LambdaFunction ? server.timeout?.toSeconds() : undefined;
  return Duration.seconds(Math.min(900, own + (serverTimeout ?? 900)));
};

/**
 * The path-form image endpoint prefixes: `/_ipx` plus any configured ones,
 * normalized (one leading slash, no trailing slash) and deduplicated.
 *
 * @param prefixes the configured prefixes, basePath-relative.
 * @returns the prefixes the proxy matches.
 */
export const imagePathPrefixes = (prefixes: readonly string[] = []): string[] => [
  ...new Set(['/_ipx', ...prefixes].map((p) => `/${trimTrailingSlashes(p.replace(/^\/+/, ''))}`).filter((p) => p !== '/')),
];

/**
 * The shared serving source (see the module doc): defines
 * `blocksServe(uri, headers, qs, method, isRestHead)` (the request path, the headers, any
 * name case, and the percent-encoded query string with its `?`), which resolves
 * to `{ statusCode, headers, body, isBase64Encoded }`, or to `null` for a
 * request to hand to `relayToServer(event)`; and `blocksQuery(params, encode)`,
 * which builds that query string from an event's parameters (one value or a
 * list of values per key).
 *
 * `toDoor(res, uri, shape)` puts a response in the door's own shape, or answers
 * the too-large 500 when that JSON reaches the door's limit.
 *
 * @param opts the prefix to strip, the SPA fallback, the app's rules and error pages, `maxRangeBytes`, which must be a positive integer, and `responseLimit`, the size in bytes at which the door fails a response JSON.
 * @returns the source, to inline ahead of an envelope handler.
 */
export const assetProxyCoreJs = (opts: AssetProxyOptions & { maxRangeBytes: number; responseLimit: number }): string => {
  const pageKey = (page: string | undefined): string => JSON.stringify((page ?? '').replace(/^\/+/, ''));
  if (!Number.isSafeInteger(opts.maxRangeBytes) || opts.maxRangeBytes < 1) {
    throw new Error(`maxRangeBytes must be a positive integer, got ${opts.maxRangeBytes}`);
  }
  return `const { S3Client, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const zlib = require('node:zlib');
const s3 = new S3Client({});
const BUCKET = process.env.ASSET_BUCKET;
const KEY_PREFIX = process.env.ASSET_KEY_PREFIX || '';
const STRIP_PREFIX = ${JSON.stringify(opts.stripPrefix ?? '')};
const SPA_FALLBACK = ${opts.spaFallback ? 'true' : 'false'};
const NOT_FOUND_PAGE = ${pageKey(opts.errorPages?.notFound)};
const IMAGE_FALLBACK = ${opts.imageFallback ? 'true' : 'false'};
const IMAGE_REMOTE_HOSTS = ${JSON.stringify(opts.imageFallback?.hosts ?? [])};
const IMAGE_PATH_PREFIXES = ${JSON.stringify(imagePathPrefixes(opts.imageFallback?.pathPrefixes))};
const SERVER_ERROR_PAGE = ${pageKey(opts.errorPages?.serverError)};
const MAX_RANGE_BYTES = ${opts.maxRangeBytes};
const RESPONSE_LIMIT = ${opts.responseLimit};
const MAX_BODY_BYTES = ${maxBodyBytes(opts.responseLimit)};
// [pattern, 1 when the server answers what has no file], first match wins.
const STATIC_ROUTES = ${JSON.stringify(
    opts.staticRoutes?.some((r) => r.fallback)
      ? opts.staticRoutes.filter((r) => r.kind === 'static').map((r) => [r.pattern, r.fallback ? 1 : 0])
      : [],
  )};

${proxyRulesJs(opts)}

const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript', mjs: 'text/javascript',
  css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', xml: 'application/xml',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  map: 'application/json', webmanifest: 'application/manifest+json',
};
// Gzipped when the client accepts it (as CloudFront compresses them).
const COMPRESSIBLE = ${COMPRESSIBLE_TYPE_RE.toString()};
const MIN_COMPRESS_BYTES = ${MIN_COMPRESS_BYTES};

function contentTypeFor(key) {
  const dot = key.lastIndexOf('.');
  const ext = dot === -1 ? '' : key.substring(dot + 1).toLowerCase();
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

// The object's own Cache-Control (set per file at upload); a default only when
// it has none: HTML always revalidates, anything else revalidates too (an
// unhashed file must not be pinned for a year).
function cacheControlFor(stored, isHtml) {
  if (stored) return stored;
  return isHtml ? 'no-cache, no-store, must-revalidate' : 'public, max-age=0, must-revalidate';
}

async function readStream(body) {
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function keyFor(uri) {
  return (KEY_PREFIX ? KEY_PREFIX.replace(/\\/+$/, '') + '/' : '') + uri.replace(/^\\/+/, '');
}

// Request header names in any case (a REST API keeps the client's).
function lowerHeaders(h) {
  const out = {};
  for (const k in h || {}) { const v = h[k]; out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v); }
  return out;
}

// The S3 key path for a request path: percent-decoded (S3 decodes the path
// behind the CloudFront door too), or null for a path that must not reach S3 —
// an encoded slash or backslash, a malformed escape, a control character or a
// backslash, or a '.' / '..' segment.
function decodePath(uri) {
  if (/%2f|%5c/i.test(uri)) return null;
  let decoded;
  try { decoded = decodeURIComponent(uri); } catch (e) { return null; }
  if (/[\\u0000-\\u001f\\u007f\\\\]/.test(decoded)) return null;
  const segs = decoded.split('/');
  for (let i = 0; i < segs.length; i++) { if (segs[i] === '.' || segs[i] === '..') return null; }
  return decoded;
}

function objectMetadata(key, res) {
  return {
    contentType: res.ContentType || contentTypeFor(key),
    cacheControl: res.CacheControl,
    etag: res.ETag,
    lastModified: res.LastModified ? new Date(res.LastModified).toUTCString() : undefined,
  };
}

// With \`gzip\`, a compressible file is read whatever its size: only its gzipped
// size says whether it fits. Any other body too large for the door is dropped
// unread (the function's memory may not hold it) and \`tooLarge\` is set.
async function fetchKey(key, conditions, gzip) {
  const input = { Bucket: BUCKET, Key: key };
  if (conditions && conditions.ifNoneMatch) input.IfNoneMatch = conditions.ifNoneMatch;
  if (conditions && conditions.ifModifiedSince) input.IfModifiedSince = conditions.ifModifiedSince;
  if (conditions && conditions.range) input.Range = conditions.range;
  const res = await s3.send(new GetObjectCommand(input));
  const meta = objectMetadata(key, res);
  if (res.ContentLength > MAX_BODY_BYTES && !(gzip && !input.Range && COMPRESSIBLE.test(meta.contentType))) {
    // An unread body holds its S3 connection, and the client has only 50.
    res.Body.destroy();
    return { tooLarge: true, ...meta };
  }
  return {
    buf: await readStream(res.Body),
    contentRange: input.Range ? res.ContentRange : undefined,
    ...meta,
  };
}

function headObject(key, conditions) {
  const input = { Bucket: BUCKET, Key: key };
  if (conditions.ifNoneMatch) input.IfNoneMatch = conditions.ifNoneMatch;
  if (conditions.ifModifiedSince) input.IfModifiedSince = conditions.ifModifiedSince;
  return s3.send(new HeadObjectCommand(input));
}

// A missing key: NoSuchKey with list access, AccessDenied without (S3 hides
// absence) — the CloudFront door maps the latter to a 404 too.
function isMiss(err) {
  const name = err && err.name;
  const status = err && err.$metadata && err.$metadata.httpStatusCode;
  return name === 'NoSuchKey' || name === 'NotFound' || name === 'AccessDenied' || status === 404 || status === 403;
}

// S3's answer to a range that starts past the end of the object.
function isRangeNotSatisfiable(err) {
  return Boolean(err && (err.name === 'InvalidRange' || (err.$metadata && err.$metadata.httpStatusCode === 416)));
}

// The one byte range a Range header asks for ('bytes=0-9', 'bytes=500-',
// 'bytes=-500'), as S3's Range parameter, at most MAX_RANGE_BYTES long: a
// longer or open-ended range is shortened (the 206's Content-Range reports the
// bytes sent, RFC 9110 section 15.3.7), so it fits the door's response limit.
// 'unsatisfiable' for 'bytes=-0' (an empty suffix, which no file satisfies);
// undefined for no range, several ranges or a malformed one, which are
// answered with the whole file (RFC 9110 lets a server ignore Range).
function singleRange(value) {
  const m = /^bytes=([0-9]*)-([0-9]*)$/i.exec(String(value || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return undefined;
  const first = m[1] === '' ? undefined : Number(m[1]);
  const last = m[2] === '' ? undefined : Number(m[2]);
  if ((first !== undefined && !Number.isSafeInteger(first)) || (last !== undefined && !Number.isSafeInteger(last))) return undefined;
  if (first === undefined) return last === 0 ? 'unsatisfiable' : 'bytes=-' + Math.min(last, MAX_RANGE_BYTES);
  if (last !== undefined && last < first) return undefined;
  const capped = first + MAX_RANGE_BYTES - 1;
  return 'bytes=' + first + '-' + (last === undefined ? capped : Math.min(last, capped));
}

// The answer to a range no byte of the file satisfies: a 416 with the size,
// unless If-Range names another version than the one stored, which gets the
// whole file (null). The validators and size come from a HEAD, which keeps the
// request's conditions (a matching If-None-Match is still a 304) and throws on
// a missing file like the read.
async function unsatisfiableRange(key, conditions, ifRange) {
  const head = await headObject(key, conditions);
  const stored = { etag: head.ETag, lastModified: head.LastModified ? new Date(head.LastModified).toUTCString() : undefined };
  if (ifRange && !ifRangeMatches(ifRange, stored)) return null;
  const size = Number(head.ContentLength);
  const headers = { 'content-type': 'text/plain; charset=utf-8' };
  if (size >= 0 && isFinite(size)) headers['content-range'] = 'bytes */' + size;
  return { statusCode: 416, headers, body: 'Range Not Satisfiable', isBase64Encoded: false };
}

// Whether an If-Range validator names the object served: a strong ETag equal
// to the object's, or a date equal to its Last-Modified (a weak ETag never
// matches; RFC 9110 requires a strong comparison).
function ifRangeMatches(value, found) {
  const v = value.trim();
  if (v.charAt(0) === '"') return Boolean(found.etag) && found.etag === v;
  if (/^W\\//i.test(v)) return false;
  const date = Date.parse(v);
  return Boolean(found.lastModified) && !isNaN(date) && date === Date.parse(found.lastModified);
}

function isNotModified(err) {
  return Boolean(err && ((err.$metadata && err.$metadata.httpStatusCode === 304) || err.name === 'NotModified'));
}

function plainResponse(statusCode, text) {
  return { statusCode, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text, isBase64Encoded: false };
}

// Baseline security headers on every response (an app header rule wins).
const SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'strict-origin-when-cross-origin',
};
function secure(res) {
  const headers = {};
  for (const name in SECURITY_HEADERS) headers[name] = SECURITY_HEADERS[name];
  for (const name in res.headers) headers[name] = res.headers[name];
  res.headers = headers;
  return res;
}

// The error pages, read once per Lambda instance (the prefix is fixed per build).
const ERROR_PAGES = {};
async function errorResponse(statusCode) {
  const page = statusCode === 404 ? NOT_FOUND_PAGE : SERVER_ERROR_PAGE;
  if (page) {
    try {
      const body = ERROR_PAGES[page] || (await fetchKey(keyFor(page))).buf;
      // None when the page is too large for the door: the plain answer.
      if (body) {
        ERROR_PAGES[page] = body;
        return {
          statusCode,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache, no-store, must-revalidate' },
          body: body.toString('base64'),
          isBase64Encoded: true,
        };
      }
    } catch (e) {
      // The page itself is unreadable: fall back to the plain answer.
    }
  }
  return plainResponse(statusCode, statusCode === 404 ? 'Not Found' : 'Internal Server Error');
}

// Whether Accept-Encoding allows gzip: a \`gzip\` (or \`*\`) entry whose q is above 0
// (\`gzip;q=0\` refuses it).
function acceptsGzip(value) {
  let star = false;
  const parts = String(value || '').split(',');
  for (let i = 0; i < parts.length; i++) {
    const params = parts[i].split(';');
    const name = params[0].trim().toLowerCase();
    let q = 1;
    for (let k = 1; k < params.length; k++) {
      const kv = params[k].split('=');
      if (kv[0].trim().toLowerCase() === 'q') q = Number(kv[1]);
    }
    if (name === 'gzip' || name === 'x-gzip') return q > 0;
    if (name === '*') star = q > 0;
  }
  return star;
}

// Gzipped bodies, per object version, for this Lambda instance (bounded).
const GZIP_CACHE = new Map();
const GZIP_CACHE_MAX = 64;
function gzipOnce(key, version, buf) {
  const id = key + '|' + version;
  let gz = GZIP_CACHE.get(id);
  if (!gz) {
    gz = zlib.gzipSync(buf);
    if (GZIP_CACHE.size >= GZIP_CACHE_MAX) GZIP_CACHE.delete(GZIP_CACHE.keys().next().value);
    GZIP_CACHE.set(id, gz);
  }
  return gz;
}

// A remote image host is allowed when it equals an allowlisted host, or
// matches a '*.' / '**.' wildcard entry (Next.js remotePatterns hostnames), or
// the allowlist has '**' (an Astro remotePattern with no hostname: any host).
function imageHostAllowed(host) {
  host = host.toLowerCase();
  for (var i = 0; i < IMAGE_REMOTE_HOSTS.length; i++) {
    var entry = IMAGE_REMOTE_HOSTS[i].toLowerCase();
    if (entry === host || entry === '**') return true;
    var star = entry.indexOf('**.') === 0 ? 3 : entry.indexOf('*.') === 0 ? 2 : 0;
    if (star && host.length > entry.length - star && host.slice(-(entry.length - star + 1)) === '.' + entry.slice(star)) return true;
  }
  return false;
}

// The source behind a framework image endpoint when the deploy has no image
// function: { uri } for a local file (served as stored), { redirect } for an
// allowed remote source, { status: 404 } otherwise; null when the request is
// not an image endpoint.
function blocksImageSource(requestUri, query) {
  if (!IMAGE_FALLBACK) return null;
  var rel = stripBasePath(requestUri, STRIP_PREFIX);
  var src;
  var prefix = null;
  for (var p = 0; p < IMAGE_PATH_PREFIXES.length; p++) {
    if (rel.indexOf(IMAGE_PATH_PREFIXES[p] + '/') === 0) { prefix = IMAGE_PATH_PREFIXES[p]; break; }
  }
  if (prefix !== null) {
    // '<prefix>/<modifiers>/<src>'; a remote source is inlined ('https://host/…'),
    // and API Gateway may collapse its '//'.
    var rest = rel.substring(prefix.length + 1);
    var slash = rest.indexOf('/');
    src = slash === -1 ? '' : rest.substring(slash + 1).replace(/^(https?):\\/+/i, '$1://');
  } else if (rel === '/_next/image' || rel === '/_image') {
    src = (query && (query.url || query.href)) || '';
    // API Gateway hands the query value over percent-decoded. A local source
    // is re-encoded into path form, so the app's redirects and the path
    // checks (control characters, backslashes, '..') see it as they see a
    // request path; a raw CR/LF or C0 byte never reaches a Location header.
    if (!/^https?:/i.test(src)) src = src.split('/').map(encodeURIComponent).join('/');
  } else {
    return null;
  }
  if (/^https?:/i.test(src)) {
    // The browser follows the redirect with WHATWG URL rules, so the host is
    // checked on the parsed URL (userinfo and '\\' would otherwise point it at
    // another host), and the redirect goes to that same parsed URL.
    var url;
    try { url = new URL(src); } catch (e) { return { status: 404 }; }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return { status: 404 };
    return imageHostAllowed(url.hostname) ? { redirect: url.href } : { status: 404 };
  }
  if (!src || src.indexOf('//') === 0) return { status: 404 };
  return { uri: src.charAt(0) === '/' ? src : '/' + src };
}

function blocksQuery(params, encode) {
  const pairs = [];
  for (const k in params || {}) {
    for (const v of [].concat(params[k])) pairs.push(encode(k) + '=' + encode(v));
  }
  return pairs.length ? '?' + pairs.join('&') : '';
}

function hasServerFallback(uri) {
  for (let i = 0; i < STATIC_ROUTES.length; i++) {
    // The home page under a base path is \`/app/\`; API Gateway REST also sends \`/app\` here.
    if (matchPattern(uri, STATIC_ROUTES[i][0]) || STATIC_ROUTES[i][0] === uri + '/') return STATIC_ROUTES[i][1] === 1;
  }
  return false;
}

// The server's answer to the door's own event, in the door's response shape. A
// streaming server answers a JSON prelude, 8 zero bytes, then the body.
let lambda;
async function relayToServer(event) {
  const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
  // One attempt: a retry would run a request the server already handled again.
  lambda = lambda || new LambdaClient({ maxAttempts: 1 });
  const out = await lambda.send(new InvokeCommand({ FunctionName: process.env.SERVER_FUNCTION, Payload: JSON.stringify(event) }));
  if (out.FunctionError) throw new Error('The server function failed: ' + out.FunctionError);
  const payload = Buffer.from(out.Payload);
  const end = payload.indexOf(Buffer.alloc(8));
  if (end === -1) return JSON.parse(payload.toString());
  const head = JSON.parse(payload.subarray(0, end).toString());
  const multiValueHeaders = Object.assign({}, head.multiValueHeaders);
  if (head.cookies && head.cookies.length) multiValueHeaders['set-cookie'] = head.cookies;
  return { statusCode: head.statusCode, headers: head.headers, multiValueHeaders, body: payload.subarray(end + 8).toString('base64'), isBase64Encoded: true };
}

// Resolves to null for a request the server answers (see relayToServer).
async function blocksServe(requestUri, requestHeaders, qs, method, isRestHead) {
  const res = await serveUri(requestUri, requestHeaders, qs, method, isRestHead);
  return res && secure(res);
}

async function serveUri(requestUri, requestHeaders, qs, method, isRestHead) {
  const redirect = blocksRedirect(requestUri, qs);
  if (redirect) {
    return { statusCode: redirect.statusCode, headers: { location: redirect.location }, body: '', isBase64Encoded: false };
  }
  const server = hasServerFallback(requestUri);
  if (server && method !== 'GET' && method !== 'HEAD') return null;
  const path = decodePath(requestUri);
  if (path === null) return server ? null : plainResponse(400, 'Bad Request');
  const req = lowerHeaders(requestHeaders);
  const file = resolveIndex(stripBasePath(path, STRIP_PREFIX), SPA_FALLBACK);
  const res = await serveFile(keyFor(file), requestUri, req, isRestHead);
  if (res) return res;
  if (!server) return errorResponse(404);
  // The other file the URL can name, before the server: \`/LICENSE\` itself, or
  // the directory index of a page with a dot in its name. A server can know the
  // file by its build and fail to read it.
  const other = file.endsWith('/index.html') ? file.slice(0, -'/index.html'.length) : file + '/index.html';
  return other ? serveFile(keyFor(other), requestUri, req, isRestHead) : null;
}

// The answer to a request for more of a file than the door can carry.
function tooLargeResponse(uri, contentType) {
  console.error('asset-proxy: ' + uri + ' is too large for this front door to send whole');
  const res = plainResponse(500, 'This file is too large to send whole. Request it in byte ranges.');
  res.headers['cache-control'] = 'no-store';
  res.headers['accept-ranges'] = 'bytes';
  // The same file can fit gzipped.
  if (COMPRESSIBLE.test(contentType)) res.headers.vary = 'accept-encoding';
  return res;
}

// \`shape(res)\`, the door's response, when its JSON fits. A body under
// MAX_BODY_BYTES can still go over with its headers.
function toDoor(res, uri, shape) {
  const out = shape(res);
  const envelope = Buffer.byteLength(JSON.stringify(Object.assign({}, out, { body: '' })));
  if (envelope + out.body.length < RESPONSE_LIMIT) return out;
  if (res.statusCode < 400) return shape(secure(tooLargeResponse(uri, res.headers['content-type'])));
  // An error page: its plain text instead.
  return shape(secure(plainResponse(res.statusCode, res.statusCode === 404 ? 'Not Found' : 'Internal Server Error')));
}

// The object as a response, or null when there is none.
async function serveFile(key, requestUri, req, isRestHead) {
  const gzip = acceptsGzip(req['accept-encoding']);
  // A weak validator names the same object (a gzipped representation's).
  const ifNoneMatch = req['if-none-match'] ? req['if-none-match'].replace(/^W\\//, '') : undefined;
  const ifModifiedSince = req['if-modified-since'] ? new Date(req['if-modified-since']) : undefined;
  const conditions = {
    ifNoneMatch,
    ifModifiedSince: ifModifiedSince && !isNaN(ifModifiedSince.getTime()) ? ifModifiedSince : undefined,
  };
  // Only REST preserves the supplied length with an empty Lambda body.
  // Leave gzip negotiation on the GET path so the gateway gets the encoded size.
  const metadataOnly = isRestHead && !gzip;
  const range = metadataOnly ? undefined : singleRange(req.range);
  const ifRange = req['if-range'];
  let found;
  try {
    if (metadataOnly) {
      const head = await headObject(key, conditions);
      if (Number.isSafeInteger(head.ContentLength) && head.ContentLength >= 0) {
        found = { ...objectMetadata(key, head), contentLength: head.ContentLength };
      }
    } else if (range === 'unsatisfiable') {
      const answer = await unsatisfiableRange(key, conditions, ifRange);
      if (answer) return answer;
    } else {
      try {
        found = await fetchKey(key, range ? Object.assign({ range }, conditions) : conditions, gzip);
      } catch (err) {
        // Past the end (or any range of an empty file): a 416, unless If-Range
        // names another version than the one stored, which gets the whole file.
        if (!range || !isRangeNotSatisfiable(err)) throw err;
        const answer = await unsatisfiableRange(key, conditions, ifRange);
        if (answer) return answer;
      }
    }
    // A range of another version than the client holds: the whole file instead.
    if (!found || (found.contentRange && ifRange && !ifRangeMatches(ifRange, found))) {
      found = await fetchKey(key, conditions, gzip);
    }
  } catch (err) {
    if (isNotModified(err)) {
      // The validator of the matched representation: the client's tag when it
      // sent one (a list names several, and S3 doesn't say which matched).
      const headers = {};
      const sent = req['if-none-match'];
      if (sent && sent.indexOf(',') === -1 && sent.trim() !== '*') headers.etag = sent.trim();
      // The app's header rules too: a cache updates its stored headers from a
      // 304, so leaving them off lets the baseline values replace them.
      const rule = blocksHeaders(requestUri);
      for (const name in rule) headers[name] = rule[name];
      return { statusCode: 304, headers, body: '', isBase64Encoded: false };
    }
    // Extensionless SPA paths already resolved to index.html, so a missing
    // file here (/missing.js, /.env) is really missing.
    return isMiss(err) ? null : errorResponse(500);
  }
  if (found.tooLarge) return tooLargeResponse(requestUri, found.contentType);
  const headers = {
    'content-type': found.contentType,
    'cache-control': cacheControlFor(found.cacheControl, found.contentType.indexOf('text/html') === 0),
  };
  if (found.lastModified) headers['last-modified'] = found.lastModified;
  headers['accept-ranges'] = 'bytes';
  // A range is of the stored bytes: sent as read, never gzipped.
  const partial = Boolean(found.contentRange);
  if (partial) headers['content-range'] = found.contentRange;
  let body = found.buf;
  const compressible = COMPRESSIBLE.test(found.contentType);
  if (compressible) headers.vary = 'accept-encoding';
  if (compressible && gzip && !partial && body.length >= MIN_COMPRESS_BYTES) {
    body = found.etag || found.lastModified ? gzipOnce(key, found.etag || found.lastModified, body) : zlib.gzipSync(body);
    if (body.length > MAX_BODY_BYTES) return tooLargeResponse(requestUri, found.contentType);
    headers['content-encoding'] = 'gzip';
    if (found.etag) headers.etag = 'W/' + found.etag.replace(/^W\\//, '');
  } else if (found.etag) {
    headers.etag = found.etag;
  }
  const rule = blocksHeaders(requestUri);
  for (const name in rule) headers[name] = rule[name];
  if (found.contentLength !== undefined) {
    headers['content-length'] = String(found.contentLength);
    return { statusCode: 200, headers, body: '', isBase64Encoded: false };
  }
  return { statusCode: partial ? 206 : 200, headers, body: body.toString('base64'), isBase64Encoded: true };
}
`;
};
