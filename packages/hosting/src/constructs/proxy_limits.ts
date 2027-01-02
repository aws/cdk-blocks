// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The response-size limit of the regional doors' Lambda asset proxies.
 *
 * The ALB and API Gateway doors serve static files through an asset-proxy
 * Lambda that returns the whole file, base64-encoded, in its JSON response.
 * So a file is capped by that path's response limit, after base64's 4/3
 * inflation — measured gzipped for a compressible type (text, JSON,
 * JavaScript, SVG, …), which the proxy gzips for a browser:
 *
 * - ALB (Lambda target): the response JSON can be at most 1 MB;
 * - API Gateway (Lambda proxy integration): Lambda's synchronous response
 *   limit, 6 MB — below API Gateway's own 10 MB payload limit, so it binds.
 *
 * The asset proxy answers a request for more than that with a 500 that says so
 * (byte ranges of the file still work). Synth lists every build asset over the
 * limit so it can be moved (to the CloudFront or stacked door, which serve
 * static files straight from S3, or to a file-storage bucket), and every one
 * that fits only gzipped.
 *
 * @internal Framework-only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { Annotations } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';

/** An ALB Lambda target's response JSON limit: AWS documents 1 MB, and a deployed ALB fails the response at 1 MiB. */
export const ALB_LAMBDA_RESPONSE_LIMIT = 1024 * 1024;
/** Lambda's synchronous response payload limit (6 MB), which binds under API Gateway's 10 MB. */
export const LAMBDA_SYNC_RESPONSE_LIMIT = 6 * 1024 * 1024;
/** Room for the response envelope and headers around the body. */
const ENVELOPE_BYTES = 2048;

/** The base64-encoded size of `bytes` bytes. */
const base64Size = (bytes: number): number => 4 * Math.ceil(bytes / 3);

/**
 * The most bytes one ranged (206) response of the asset proxy carries under a
 * response limit: what fits after base64's 4/3 inflation and the envelope,
 * rounded down to a 64 KiB multiple. A longer range (an open-ended
 * `bytes=0-`, as a browser's first media request is) is shortened to this, so
 * it fits the door instead of failing; the `Content-Range` reports the bytes
 * sent and the client asks for the rest (RFC 9110 section 15.3.7).
 *
 * @param limitBytes the door's response limit ({@link ALB_LAMBDA_RESPONSE_LIMIT} or {@link LAMBDA_SYNC_RESPONSE_LIMIT}).
 * @returns the range cap in bytes.
 */
export const maxRangeBytes = (limitBytes: number): number => {
  const fits = Math.floor((limitBytes - ENVELOPE_BYTES) / 4) * 3;
  return Math.max(64 * 1024, Math.floor(fits / (64 * 1024)) * 64 * 1024);
};

/**
 * The most bytes a response body of the asset proxy can have before its base64
 * alone is over a response limit. A larger file is refused unread; the proxy
 * checks the rest again with the headers around it.
 *
 * @param limitBytes the door's response limit ({@link ALB_LAMBDA_RESPONSE_LIMIT} or {@link LAMBDA_SYNC_RESPONSE_LIMIT}).
 * @returns the body cap in bytes.
 */
export const maxBodyBytes = (limitBytes: number): number => Math.floor(limitBytes / 4) * 3;

/** The file extensions the asset proxy gzips for a browser (its compressible content types). */
const COMPRESSIBLE_EXTENSIONS = new Set(['html', 'htm', 'js', 'mjs', 'cjs', 'css', 'json', 'map', 'svg', 'txt', 'xml', 'webmanifest']);

/**
 * Every file under `dir`, as `[urlPath, bytes, fullPath]` (`urlPath` starts with `/`).
 *
 * Links are followed, as they are in the uploaded asset. A link to a folder the
 * walk is already in is skipped, and so is a broken one.
 */
export const listFiles = (dir: string): Array<[string, number, string]> => {
  if (!fs.existsSync(dir)) return [];
  const out: Array<[string, number, string]> = [];
  const walk = (current: string, inside: readonly string[]) => {
    const real = fs.realpathSync(current);
    if (inside.includes(real)) return;
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stats = fs.statSync(full, { throwIfNoEntry: false });
      if (stats?.isDirectory()) walk(full, [...inside, real]);
      else if (stats?.isFile()) out.push([`/${path.relative(dir, full).split(path.sep).join('/')}`, stats.size, full]);
    }
  };
  walk(dir, []);
  return out;
};

/** The size the proxy sends: gzipped for a compressible type, else as stored. Read only for files already over the limit. */
const servedSize = (full: string, bytes: number): number => {
  const ext = path.extname(full).slice(1).toLowerCase();
  return COMPRESSIBLE_EXTENSIONS.has(ext) ? gzipSync(fs.readFileSync(full)).length : bytes;
};

/** A CloudFront behavior path pattern as a matcher (`*` matches any characters, `/` included). */
const behaviorMatcher = (pattern: string): RegExp =>
  new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${Math.ceil(bytes / 1024)} KiB`;

/** What {@link warnOversizedProxyAssets} checks. */
export type ProxyAssetCheck = {
  /** The door's name in the message (e.g. `ALB`). */
  readonly door: string;
  /** The response limit in bytes. */
  readonly limitBytes: number;
  /** The limit as written in the message (e.g. `1 MB`). */
  readonly limitLabel: string;
  /** The build's static output directory. */
  readonly staticDir: string;
  /** The URL prefix the files are served under (basePath). @default '' */
  readonly urlPrefix?: string;
  /** Path patterns served elsewhere (e.g. from S3 by an edge in front); files they match are skipped. */
  readonly servedElsewhere?: readonly string[];
};

/**
 * Warn at synth (`@aws-cdk-blocks/hosting:AssetExceedsProxyLimit`) listing every
 * build asset whose base64-encoded response would exceed the door's limit: those
 * that never fit, and those that fit only gzipped (a compressible type), which a
 * client that doesn't accept gzip can't get whole.
 *
 * @param scope the construct to annotate.
 * @param check the door, its limit, and the build output.
 */
export const warnOversizedProxyAssets = (scope: IConstruct, check: ProxyAssetCheck): void => {
  const skip = (check.servedElsewhere ?? []).map(behaviorMatcher);
  const prefix = check.urlPrefix ?? '';
  const fits = (bytes: number): boolean => base64Size(bytes) + ENVELOPE_BYTES <= check.limitBytes;
  const tooLarge: string[] = [];
  const gzipOnly: string[] = [];
  const files = listFiles(check.staticDir).sort((a, b) => b[1] - a[1]);
  for (const [rel, bytes, full] of files) {
    const url = `${prefix}${rel}`;
    if (fits(bytes) || skip.some((m) => m.test(url))) continue;
    (fits(servedSize(full, bytes)) ? gzipOnly : tooLarge).push(`${url} (${formatBytes(bytes)})`);
  }
  if (tooLarge.length === 0 && gzipOnly.length === 0) return;
  const parts = [
    `The ${check.door} front door's asset proxy returns a file base64-encoded (gzipped first when it is compressible and ` +
      `the client accepts gzip) in the Lambda response, which is limited to ${check.limitLabel}. A request for more gets a 500; byte ranges still work.`,
  ];
  if (tooLarge.length > 0) parts.push(`${tooLarge.length} build asset(s) are too large to be sent whole: ${tooLarge.join(', ')}.`);
  if (gzipOnly.length > 0) {
    parts.push(
      `${gzipOnly.length} build asset(s) fit only gzipped, so they load in browsers but not in a client that doesn't accept gzip: ${gzipOnly.join(', ')}.`,
    );
  }
  parts.push('Serve them from the CloudFront door or the stacked door (static files come straight from S3), or from a file bucket.');
  Annotations.of(scope).addWarningV2('@aws-cdk-blocks/hosting:AssetExceedsProxyLimit', parts.join(' '));
};
