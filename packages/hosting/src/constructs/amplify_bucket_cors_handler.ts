// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom-resource handler that adds the Amplify site's origins to the CORS
 * configuration of each FileBucket in the stack (see `AmplifyBucketCors`), so
 * the site can use presigned upload and download URLs.
 *
 * Why a custom resource and not the bucket's own `CorsConfiguration`: the site
 * URL is known only once the site deploy has run, and the site deploy waits for
 * the API, whose handler's IAM policy names the bucket. Declaring the URL on the
 * bucket would make CloudFormation refuse the template as a dependency cycle.
 *
 * The rule:
 * - has the fixed ID {@link RULE_ID}. Every other rule (the app's own
 *   `corsRules`) is kept as it is.
 * - allows GET, PUT and HEAD from the environment's own URL only.
 * - is put back on every Create and Update. CloudFormation rewrites a bucket's
 *   CORS configuration when the bucket's declared rules change, which drops
 *   this rule; the resource's properties carry those declared rules, so the same
 *   stack update reruns this handler after the bucket.
 * - is removed from a bucket the resource no longer lists, and from every bucket
 *   on Delete. A bucket that is already gone, or that this function may no
 *   longer reach, is not an error (see removeRule).
 * - CloudFormation leaves it in place on a bucket update that doesn't change the
 *   bucket's CORS: a tags-only and a lifecycle-only update were verified live.
 */

/** The ID of the rule this handler owns on each bucket. */
export const RULE_ID = 'cdk-blocks-amplify-site';
/** Bump when siteRule changes what it allows, so deployed stacks put the new rule. */
export const RULE_VERSION = '2';

export type CorsRule = {
  ID?: string;
  AllowedOrigins: string[];
  AllowedMethods: string[];
  AllowedHeaders?: string[];
  ExposeHeaders?: string[];
  MaxAgeSeconds?: number;
};

/** The custom resource's properties, as CloudFormation passes them (all strings). */
export type BucketCorsProps = {
  /** JSON array of bucket names. */
  Buckets: string;
  /** The environment's URL, e.g. https://my-app.amplify.app. */
  Url: string;
  /** The environment's name, for the physical ID. */
  EnvironmentName: string;
  /** The buckets' declared CORS rules, so a change to them reruns this handler. Not read. */
  Declared?: string;
  /** The rule's version: changing what the rule allows changes it, so existing stacks rerun. Not read. */
  RuleVersion?: string;
};

type CfnEvent = {
  RequestType: 'Create' | 'Update' | 'Delete';
  PhysicalResourceId?: string;
  ResourceProperties: BucketCorsProps & { ServiceToken?: string };
  OldResourceProperties?: BucketCorsProps;
};

/** The S3 calls the handler makes. Injected so tests can fake them. */
export type BucketCorsApi = {
  /** The bucket's CORS rules; [] when it has none. Throws a NoSuchBucket error for a missing bucket. */
  getRules(bucket: string): Promise<CorsRule[]>;
  /** Replace the bucket's CORS rules; an empty list removes the configuration. */
  putRules(bucket: string, rules: CorsRule[]): Promise<void>;
  log(line: string): void;
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A host name: lowercase letters, digits, hyphens and dots, no leading or trailing dot or hyphen. */
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/**
 * The rule this handler adds: the environment's own origin only. Each stack's
 * buckets trust only that stack's environment, as its API does, so production's
 * buckets never allow preview or per-deployment URLs.
 */
export function siteRule(url: string): CorsRule {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`The site URL ${JSON.stringify(url)} is not an https URL.`);
  }
  if (u.protocol !== 'https:') throw new Error(`The site URL ${JSON.stringify(url)} is not an https URL.`);
  if (!HOST.test(u.hostname) || u.hostname.includes('..')) throw new Error(`The site URL ${JSON.stringify(url)} has a host this handler can't read.`);
  return {
    ID: RULE_ID,
    AllowedOrigins: [u.origin],
    AllowedMethods: ['GET', 'PUT', 'HEAD'],
    AllowedHeaders: ['*'],
    ExposeHeaders: ['ETag'],
    MaxAgeSeconds: 3000,
  };
}

const errorName = (e: unknown) => (e as { name?: string }).name ?? (e as { Code?: string }).Code;
const isNoSuchBucket = (e: unknown) => errorName(e) === 'NoSuchBucket';
const isAccessDenied = (e: unknown) => errorName(e) === 'AccessDenied' || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 403;

const bucketsOf = (p: BucketCorsProps | undefined): string[] => (p?.Buckets ? (JSON.parse(p.Buckets) as string[]) : []);

/** Put this handler's rule on one bucket, replacing an earlier one, and keeping every other rule. */
async function addRule(api: BucketCorsApi, bucket: string, rule: CorsRule): Promise<void> {
  const others = (await api.getRules(bucket)).filter((r) => r.ID !== RULE_ID);
  await api.putRules(bucket, [...others, rule]);
  api.log(`Allowed ${rule.AllowedOrigins.join(', ')} on ${bucket}.`);
}

/**
 * Take this handler's rule off one bucket. A missing bucket or rule is not an
 * error, and neither is AccessDenied: CloudFormation narrows this function's
 * policy to the buckets listed now before it runs, so a bucket the resource
 * used to list (replaced, renamed or removed, in an update or its rollback) is
 * no longer reachable. That bucket is on its way out, and a leftover rule on it
 * is harmless.
 */
async function removeRule(api: BucketCorsApi, bucket: string): Promise<void> {
  try {
    const rules = await api.getRules(bucket);
    if (!rules.some((r) => r.ID === RULE_ID)) return;
    await api.putRules(bucket, rules.filter((r) => r.ID !== RULE_ID));
    api.log(`Removed the site's origins from ${bucket}.`);
  } catch (e) {
    if (isNoSuchBucket(e)) return;
    if (isAccessDenied(e)) {
      api.log(`Left the site's origins on ${bucket}: this resource no longer lists it, so it may not change it.`);
      return;
    }
    throw e;
  }
}

export async function onEvent(event: CfnEvent, api: BucketCorsApi): Promise<{ PhysicalResourceId: string }> {
  const p = event.ResourceProperties;
  const id = event.PhysicalResourceId ?? `amplify-bucket-cors-${p.EnvironmentName}`;
  const buckets = bucketsOf(p);
  if (event.RequestType === 'Delete') {
    for (const b of buckets) await removeRule(api, b);
    return { PhysicalResourceId: id };
  }
  const rule = siteRule(p.Url);
  for (const b of buckets) await addRule(api, b, rule);
  if (event.RequestType === 'Update') {
    for (const b of bucketsOf(event.OldResourceProperties).filter((x) => !buckets.includes(x))) await removeRule(api, b);
  }
  return { PhysicalResourceId: id };
}
