// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared default values for the hosting package.
 */

import { randomUUID } from 'node:crypto';
import { HostingError } from './hosting_error.js';

/**
 * S3 object key for the SSR error page used in CloudFront 5xx error responses.
 */
export const ERROR_PAGE_KEY = '_error.html';

/**
 * S3 object key for the built-in default 404 page. Used for multi-page
 * static sites (`staticAssets.spaFallback === false`) that did NOT emit
 * their own `404.html` and whose user did not supply `errorPages.notFound`.
 * Without it, a missing path on such a site falls through to CloudFront's
 * raw S3-OAC 403 XML body. This mirrors the SSR default error page so all
 * deploy shapes get a branded not-found page instead of a raw error.
 */
export const NOT_FOUND_PAGE_KEY = '_not_found.html';

/**
 * Default port for SSR server processes (Lambda Web Adapter).
 */
export const SSR_DEFAULT_PORT = 3000;

/**
 * Build ID validation pattern: alphanumeric with hyphens, max 64 chars.
 */
export const BUILD_ID_PATTERN = /^[a-zA-Z0-9-]{1,64}$/;

/**
 * Generate CloudFront Function code that prepends the build ID prefix to request URIs.
 * This enables atomic deploys — all assets are stored under `builds/{buildId}/`.
 */
export const generateBuildIdFunctionCode = (buildId: string): string => {
  if (!BUILD_ID_PATTERN.test(buildId)) {
    throw new HostingError('InvalidBuildIdError', {
      message: `Build ID must be alphanumeric with hyphens, max 64 chars. Got: ${buildId}`,
      resolution:
        'Ensure build ID contains only letters, numbers, and hyphens.',
    });
  }
  return `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  // Resolve directory-style and bare paths to <name>/index.html so the
  // S3 origin (REST API, no website-mode auto-resolution) can find them.
  // Triggers when the path ends with "/" or has no file extension.
  if (uri.endsWith('/')) {
    uri = uri + 'index.html';
  } else {
    var lastSegment = uri.substring(uri.lastIndexOf('/') + 1);
    if (lastSegment.indexOf('.') === -1) {
      uri = uri + '/index.html';
    }
  }
  // Prepend build ID prefix for atomic deployment
  request.uri = '/builds/${buildId}' + uri;
  return request;
}`;
};

/**
 * Generate a unique Build ID based on the current timestamp.
 */
export const generateBuildId = (): string => {
  const timestamp = Date.now().toString(36);
  const unique = randomUUID().split('-')[0];
  return `${timestamp}-${unique}`;
};

/**
 * Manifest redirect entry. Mirrors `Redirect` in `manifest/types.ts` but
 * imported by string here to avoid a circular dep.
 */
export type RedirectEntry = {
  source: string;
  destination: string;
  statusCode: 301 | 302 | 307 | 308;
};

/**
 * Generate CloudFront Function code that handles manifest redirects + the
 * build-id rewrite for static assets.
 *
 * Why combined: CloudFront allows exactly one function per behavior per
 * event type. The default behavior already needs the build-id rewrite for
 * static assets; we tack the redirect check onto the same function so a
 * matching redirect short-circuits before the rewrite runs.
 *
 * Match semantics:
 *   - Exact match: `/old-page` matches only `/old-page`.
 *   - Suffix wildcard: `/old/*` matches `/old/anything/here`.
 *   - The captured tail is appended to the destination if the destination
 *     also ends with `*` (e.g. `/old/* -> /new/*` rewrites the tail).
 *
 * Limit: CloudFront Functions are capped at 10 KB compiled and 1 ms CPU.
 * Encoding hundreds of redirects would blow that budget — we cap at 100
 * entries here and throw at synth time if exceeded. Customers with more
 * should consolidate or use middleware.
 */
export const MAX_REDIRECTS_IN_FUNCTION = 100;

/**
 * Generate the JS source of a CloudFront viewer-request handler that
 * checks `event.request.uri` against the manifest's redirect table and
 * returns a 30x response on match. Returns just the redirect-check
 * snippet (no `handler` wrapper) so it can be composed with other logic
 * in callers that already have their own handler.
 */
export const generateRedirectCheckSnippet = (
  redirects: RedirectEntry[],
): string => {
  if (redirects.length === 0) return '';
  const table = JSON.stringify(redirects);
  return `
  var __redirects = ${table};
  for (var __i = 0; __i < __redirects.length; __i++) {
    var __r = __redirects[__i];
    var __src = __r.source;
    var __matched = false;
    var __tail = '';
    if (__src.indexOf('*') === -1) {
      if (uri === __src) { __matched = true; }
    } else if (__src.charAt(__src.length - 1) === '*') {
      var __prefix = __src.substring(0, __src.length - 1);
      if (uri.indexOf(__prefix) === 0) {
        __matched = true;
        __tail = uri.substring(__prefix.length);
      }
    }
    if (__matched) {
      var __dest = __r.destination;
      // Guard on the DESTINATION trailing '*', not __tail truthiness: an exact
      // hit on a wildcard prefix yields __tail '' , and a truthiness guard would
      // skip the splice and leak a literal '*' into Location. Always strip the
      // trailing '*' and append the (possibly empty) tail.
      if (__dest.charAt(__dest.length - 1) === '*') {
        __dest = __dest.substring(0, __dest.length - 1) + (__tail || '');
      }
      return {
        statusCode: __r.statusCode,
        statusDescription: 'Redirect',
        headers: { location: { value: __dest } },
      };
    }
  }`;
};

/**
 * Validates an array of redirect entries against CloudFront Function limits.
 * Throws if the redirect count exceeds the function size cap or if any
 * entry uses an invalid HTTP status code.
 */
export const validateRedirects = (redirects: RedirectEntry[]): void => {
  if (redirects.length > MAX_REDIRECTS_IN_FUNCTION) {
    throw new HostingError('TooManyRedirectsError', {
      message: `Manifest declares ${redirects.length} redirects, but CloudFront Functions are limited to ~10 KB. Cap is ${MAX_REDIRECTS_IN_FUNCTION}.`,
      resolution:
        'Consolidate redirect rules or move them to your SSR handler / middleware.',
    });
  }
  for (const r of redirects) {
    if (![301, 302, 307, 308].includes(r.statusCode)) {
      throw new HostingError('InvalidRedirectError', {
        message: `Redirect status ${r.statusCode} is not a redirect status`,
        resolution: 'Use 301, 302, 307, or 308.',
      });
    }
  }
};
