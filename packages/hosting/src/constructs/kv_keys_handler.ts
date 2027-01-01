// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom-resource Lambda that writes key/value entries into a CloudFront
 * KeyValueStore (KVS) at deploy time.
 *
 * Why a custom resource: CDK's `KeyValueStore` + `ImportSource` only seed the
 * store at CREATE time. A redeploy that changes the route table or the active
 * `buildId` needs a LIVE update of an existing store — which the CloudFormation
 * resource doesn't do. We perform it via the `cloudfront-keyvaluestore`
 * data-plane API (DescribeKeyValueStore → get ETag → UpdateKeys), the same
 * mechanism SST's `KvKeys` provider uses.
 *
 * Atomicity: this resource is wired (in the construct) to depend on the asset
 * `BucketDeployment`s, so the KV flip that activates a new `buildId` happens
 * only AFTER that build's assets are uploaded to S3 — preserving the
 * atomic-deploy cutover guarantee.
 *
 * Bundling: pre-bundled at BUILD time via `scripts/bundle-handlers.mjs`
 * (esbuild → `kv_keys_handler_bundle.mjs`) and shipped through
 * `Code.fromAsset`, NOT bundled at synth via `NodejsFunction`. Reason:
 * `@aws-sdk/client-cloudfront-keyvaluestore` is NOT in the Lambda runtime
 * baseline (it requires SigV4a signing), and a synth-time `NodejsFunction`
 * would resolve `projectRoot`/lockfile under `node_modules/` once this package
 * is installed from npm and fail. See `kv_keys.ts` for the asset wiring.
 */
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  ResourceNotFoundException,
  UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
// The cloudfront-keyvaluestore data-plane API signs with SigV4a (region-
// agnostic). The client uses @aws-sdk/signature-v4-multi-region, which loads
// the pure-JS SigV4a impl from @aws-sdk/signature-v4a at runtime via an
// OPTIONAL dynamic require — esbuild tree-shakes that away, so the Lambda fails
// with "Neither CRT nor JS SigV4a implementation is available". Importing it
// for side effects forces esbuild to bundle it and registers the JS signer.
import '@aws-sdk/signature-v4a';
import {
  S3Client,
  ListObjectsV2Command,
  PutObjectTaggingCommand,
  DeleteObjectTaggingCommand,
} from '@aws-sdk/client-s3';
import { BUILD_STATE_TAG_KEY, BUILD_STATE_SUPERSEDED } from './build_tags.js';

type Entries = Record<string, string>;

type Context = { getRemainingTimeInMillis(): number };

type Event = {
  RequestType: 'Create' | 'Update' | 'Delete';
  ResourceProperties: {
    KvsArn: string;
    /**
     * Hosting bucket that holds `builds/<id>/...`. Enables the build-state
     * tagging at cutover (#480). Optional so older templates / unit tests that
     * omit it simply skip tagging.
     */
    BucketName?: string;
    /** JSON string of the desired key→value map. */
    Entries: string;
  };
  OldResourceProperties?: {
    Entries?: string;
  };
};

// CloudFront UpdateKeys limit: 50 keys OR 3 MB per request, whichever first.
const MAX_KEYS_PER_REQUEST = 50;
const MAX_BYTES_PER_REQUEST = 3 * 1024 * 1024;

/**
 * Store key with the `DeployRecord` as JSON. No template names it, so a
 * route-table diff keeps it.
 */
const REPLACED_BUILDS_KEY = 'replaced-builds';
// CloudFront rejects values above 1 KB.
const MAX_REPLACED_BUILDS_BYTES = 1000;
/**
 * How long after its start a run retries reading the record and may claim the store: a new `GetKey`
 * grant takes time to apply. MUST stay well below the minute after which the rollback of a cancelled
 * update can run: a released handler leaves no start time, so a later claim could switch after it.
 */
const RECORD_WAIT_MS = 30_000;
const RECORD_RETRY_MS = 2_000;

// `sigv4aSigningRegionSet: ['*']` — KVS is a global service; the multi-region
// SigV4a signer needs a region set and '*' is the documented value for global.
const client = new CloudFrontKeyValueStoreClient({
  sigv4aSigningRegionSet: ['*'],
});

const S3_CONCURRENCY = 50;

// `adaptive`: under a sustained 503 SlowDown the default mode runs out of retry
// tokens and fails calls; this one lowers its request rate instead.
const s3 = new S3Client({
  retryMode: 'adaptive',
  maxAttempts: 10,
  requestHandler: { httpsAgent: { maxSockets: S3_CONCURRENCY } },
});

/** How long a request in flight at a deadline may still take. */
const IN_FLIGHT_MS = 5_000;
/** Kept free for `IN_FLIGHT_MS`, the key write and the response. */
const RESERVED_MS = 30_000;

/**
 * Extract the active buildId (`meta.b`) from a stringified entries map. The
 * KVS `meta` value is itself a JSON blob (`{"b":"<buildId>",...}`), so this
 * double-parses: outer map → `meta` string → `.b`. Returns undefined on any
 * malformed / missing input (callers treat undefined as "nothing to do").
 * Exported for unit testing.
 */
export function activeBuildId(entriesJson?: string): string | undefined {
  if (!entriesJson) return undefined;
  try {
    const entries = JSON.parse(entriesJson) as Entries;
    if (typeof entries.meta !== 'string') return undefined;
    const meta = JSON.parse(entries.meta) as { b?: unknown };
    return typeof meta.b === 'string' ? meta.b : undefined;
  } catch {
    return undefined;
  }
}

/** At `stop` no new call starts. At `abort` the ones in flight are cut off and not retried. */
type Deadline = { stop: AbortSignal; abort: AbortSignal };

function deadlineIn(ms: number): Deadline {
  const stopMs = Math.max(0, ms);
  return { stop: AbortSignal.timeout(stopMs), abort: AbortSignal.timeout(stopMs + IN_FLIGHT_MS) };
}

/**
 * Run `work` on every item, `S3_CONCURRENCY` at a time. The first error or the
 * deadline stops it. Settles only when no request is in flight any more: a tag
 * request that outlived the handler could reach a build that is live again.
 */
async function forEachConcurrently<T>(
  items: T[],
  deadline: Deadline,
  work: (item: T) => Promise<unknown>,
): Promise<void> {
  let next = 0;
  const workers = Promise.allSettled(
    Array.from({ length: Math.min(S3_CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        try {
          deadline.stop.throwIfAborted();
          await work(items[next++]);
        } catch (err) {
          next = items.length;
          throw err;
        }
      }
    }),
  );
  // The SDK's own waits between retries ignore the signal and can be long.
  const cutOff = new Promise<never>((_, reject) => {
    deadline.abort.addEventListener('abort', () => reject(deadline.abort.reason), { once: true });
  });
  const failed = (await Promise.race([workers, cutOff])).find((worker) => worker.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Run `work` on the objects of a build that a handler run up to the store write
 * at `storeWritten` can have tagged. Tagging and untagging share this rule, and
 * the store's time only grows, so a later deploy finds every tagged object. An
 * upload replaces an object with an untagged, newer version.
 */
async function forEachMaybeTagged(
  Bucket: string,
  buildId: string,
  storeWritten: Date | undefined,
  deadline: Deadline,
  work: (key: string) => Promise<unknown>,
): Promise<void> {
  let ContinuationToken: string | undefined;
  do {
    deadline.stop.throwIfAborted();
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket, Prefix: `builds/${buildId}/`, ContinuationToken }),
      { abortSignal: deadline.abort },
    );
    const keys = (page.Contents ?? []).flatMap(({ Key, LastModified }) =>
      Key && (!LastModified || !storeWritten || LastModified <= storeWritten) ? [Key] : [],
    );
    await forEachConcurrently(keys, deadline, work);
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
}

/**
 * Remove the build-state tag from the objects of the build that is about to go
 * live, so the `DeleteOldBuilds` lifecycle rule can never expire a live build
 * (#480). MUST run, and succeed, before the cutover. A newly uploaded build is
 * newer than the last store write and needs only the listing.
 */
async function clearBuildState(
  Bucket: string,
  buildId: string,
  storeWritten: Date | undefined,
  deadline: Deadline,
): Promise<void> {
  await forEachMaybeTagged(Bucket, buildId, storeWritten, deadline, (Key) =>
    s3.send(new DeleteObjectTaggingCommand({ Bucket, Key }), { abortSignal: deadline.abort }),
  );
}

/**
 * Tag the objects of a replaced build as SUPERSEDED, so the `DeleteOldBuilds`
 * lifecycle rule reclaims them (#480).
 */
async function supersedeBuild(
  Bucket: string,
  buildId: string,
  storeWritten: Date,
  deadline: Deadline,
): Promise<void> {
  await forEachMaybeTagged(Bucket, buildId, storeWritten, deadline, (Key) =>
    s3.send(
      new PutObjectTaggingCommand({
        Bucket,
        Key,
        Tagging: { TagSet: [{ Key: BUILD_STATE_TAG_KEY, Value: BUILD_STATE_SUPERSEDED }] },
      }),
      { abortSignal: deadline.abort },
    ),
  );
}

/** `run`: start time of the newest handler run. `builds`: replaced ids, oldest first, still to be tagged. */
type DeployRecord = { run: number; builds: string[] };

async function readRecord(KvsARN: string): Promise<DeployRecord> {
  let value: string | undefined;
  try {
    value = (await client.send(new GetKeyCommand({ KvsARN, Key: REPLACED_BUILDS_KEY }))).Value;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return { run: 0, builds: [] };
    throw err;
  }
  const { run, builds } = (JSON.parse(value ?? '') ?? {}) as Partial<DeployRecord>;
  if (typeof run !== 'number' || !Array.isArray(builds) || !builds.every((id) => typeof id === 'string')) {
    throw new SyntaxError('Unexpected content');
  }
  return { run, builds };
}

/** The record's value. Drops the oldest ids when it would not fit the store. */
function recordValue({ run, builds }: DeployRecord): string {
  const ids = [...builds];
  let value = JSON.stringify({ run, builds: ids });
  while (byteLen(value) > MAX_REPLACED_BUILDS_BYTES) {
    console.warn(`The list of replaced builds is full; build ${ids.shift()} stays untagged.`);
    value = JSON.stringify({ run, builds: ids });
  }
  return value;
}

/**
 * Claim the store for the run that started at `run`. CloudFormation does not
 * wait for the run of a cancelled update, so its rollback can overlap it. The
 * claim changes the store's ETag, which makes the older run's switch fail.
 * `storeWritten` is the time before the claim: the claim itself tags nothing.
 */
async function claimStore(KvsARN: string, run: number) {
  for (let lost = 0; ; ) {
    const { ETag: IfMatch, LastModified: storeWritten } = await describeStore(KvsARN);
    let record: DeployRecord;
    try {
      record = await readRecord(KvsARN);
    } catch (err) {
      // Never claim without the record: it may name a newer run.
      if (err instanceof SyntaxError || Date.now() + RECORD_RETRY_MS > run + RECORD_WAIT_MS) {
        throw new Error(
          `Could not read the key "${REPLACED_BUILDS_KEY}" of the route store ${KvsARN}. ` +
            `Nothing was switched, and a retry is safe. ${String(err)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS));
      continue;
    }
    const { run: newest, builds } = record;
    if (newest > run) throw new Error('A newer deploy or rollback has taken over the route store; this run stops.');
    // Also after a successful read: its answer can have been slow.
    if (Date.now() > run + RECORD_WAIT_MS) {
      throw new Error(
        `Could not claim the route store ${KvsARN} in time. Nothing was switched, and a retry is safe.`,
      );
    }
    try {
      const Puts = [{ Key: REPLACED_BUILDS_KEY, Value: recordValue({ run, builds }) }];
      const { ETag } = await client.send(new UpdateKeysCommand({ KvsARN, IfMatch, Puts }));
      return { ETag, storeWritten, builds };
    } catch (err) {
      // The service reports a lost ETag race under more than one error name.
      if (++lost === 10 || (await describeStore(KvsARN)).ETag === IfMatch) throw err;
    }
  }
}

/**
 * Tag the builds in `replaced` and return the ones that are not done yet, for
 * the next deploy. Newest first, so that one build too large to finish cannot
 * hold up the others. Best effort: an untagged build only costs storage.
 */
async function supersedeBuilds(
  bucket: string,
  replaced: string[],
  storeWritten: Date,
  deadline: Deadline,
): Promise<string[]> {
  const pending = [...replaced];
  try {
    while (pending.length > 0) {
      await supersedeBuild(bucket, pending[pending.length - 1], storeWritten, deadline);
      pending.pop();
    }
  } catch (err) {
    console.warn(`Failed to tag all replaced builds as superseded; the next deploy tries again. ${String(err)}`);
  }
  return pending;
}

const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

export type Put = { Key: string; Value: string };
export type Delete = { Key: string };

/**
 * Pure diff of desired vs. previous entries into the puts/deletes the route-
 * table flip needs: a put for every new-or-changed key, a delete for every key
 * that disappeared. Exported (with {@link batches}) so the load-bearing
 * cutover logic is unit-testable without the SDK.
 */
export function computeDiff(
  desired: Entries,
  previous: Entries,
): { puts: Put[]; deletes: Delete[] } {
  const puts = Object.entries(desired)
    .filter(([k, v]) => previous[k] !== v)
    .map(([Key, Value]) => ({ Key, Value }));
  const deletes = Object.keys(previous)
    .filter((k) => !(k in desired))
    .map((Key) => ({ Key }));
  return { puts, deletes };
}

/**
 * Split desired puts + deletes into UpdateKeys batches that respect the
 * 50-key / 3 MB-per-request ceiling. Exported for unit testing of the batch
 * boundaries (an off-by-one here would partial-apply the route table
 * mid-cutover and surface as an opaque deploy-time failure).
 */
export function* batches(
  puts: Put[],
  deletes: Delete[],
): Generator<{ puts: Put[]; deletes: Delete[] }> {
  let curPuts: typeof puts = [];
  let curDeletes: typeof deletes = [];
  let count = 0;
  let bytes = 0;
  const flush = function* (): Generator<{ puts: typeof puts; deletes: typeof deletes }> {
    if (curPuts.length || curDeletes.length) {
      yield { puts: curPuts, deletes: curDeletes };
      curPuts = [];
      curDeletes = [];
      count = 0;
      bytes = 0;
    }
  };
  for (const p of puts) {
    const sz = byteLen(p.Key) + byteLen(p.Value);
    // The record of replaced builds and `meta`, which follows it, share a
    // request: the record must never disagree with the build that is live.
    const slots = p.Key === REPLACED_BUILDS_KEY ? 2 : 1;
    if (count + slots > MAX_KEYS_PER_REQUEST || bytes + sz > MAX_BYTES_PER_REQUEST) {
      yield* flush();
    }
    curPuts.push(p);
    count++;
    bytes += sz;
  }
  for (const d of deletes) {
    // Deletes are gated on the key COUNT only (not bytes, unlike puts above):
    // a delete carries just the key (≤512 B, the KVS key-size limit) and no
    // value, so a 50-key batch is at most ~25 KB — far under the 3 MB request
    // ceiling. Tracking bytes here would never change the batching outcome.
    if (count + 1 > MAX_KEYS_PER_REQUEST) {
      yield* flush();
    }
    curDeletes.push(d);
    count++;
  }
  yield* flush();
}

const describeStore = (kvsArn: string) =>
  client.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }));

async function applyUpdate(
  kvsArn: string,
  desired: Entries,
  previous: Entries,
  ifMatch?: string,
): Promise<void> {
  const { puts, deletes } = computeDiff(desired, previous);

  if (puts.length === 0 && deletes.length === 0) return;

  let etag = ifMatch ?? (await describeStore(kvsArn)).ETag;
  for (const batch of batches(puts, deletes)) {
    const res = await client.send(
      new UpdateKeysCommand({
        KvsARN: kvsArn,
        IfMatch: etag,
        Puts: batch.puts,
        Deletes: batch.deletes,
      }),
    );
    etag = res.ETag;
  }
}

/**
 * The set of keys to drain on a Delete. CloudFormation does NOT populate
 * `OldResourceProperties` on Delete — the last-deployed props arrive in
 * `ResourceProperties` — so we must read `ResourceProperties.Entries`. Reading
 * `OldResourceProperties` here (as a previous version did) always yielded `{}`,
 * so nothing was ever drained. Exported for unit testing.
 */
export function deleteDrainSet(event: Event): Entries {
  const json = event.ResourceProperties?.Entries;
  return json ? (JSON.parse(json) as Entries) : {};
}

export async function handler(event: Event, context: Context): Promise<{ PhysicalResourceId: string }> {
  const run = Date.now();
  const { KvsArn, Entries: entriesJson } = event.ResourceProperties;
  const physicalId = `kvkeys-${KvsArn.split('/').pop() ?? 'store'}`;

  if (event.RequestType === 'Delete') {
    await applyUpdate(KvsArn, {}, deleteDrainSet(event));
    return { PhysicalResourceId: physicalId };
  }

  const desired = JSON.parse(entriesJson) as Entries;
  // Previous state is taken from CloudFormation properties, not read from the
  // store: on Update, the prior template's Entries; on Create, empty (the store
  // is created fresh with no ImportSource). The diff of desired vs. previous
  // therefore only adds/overwrites keys and deletes keys the prior template
  // had; keys present in the store but in neither template are left untouched.
  const previous: Entries =
    event.RequestType === 'Update' && event.OldResourceProperties?.Entries
      ? (JSON.parse(event.OldResourceProperties.Entries) as Entries)
      : {};

  const bucket = event.RequestType === 'Update' ? event.ResourceProperties.BucketName : undefined;
  const oldBuildId = activeBuildId(event.OldResourceProperties?.Entries);
  const newBuildId = activeBuildId(entriesJson);
  if (event.RequestType === 'Create') {
    await applyUpdate(KvsArn, desired, previous);
    return { PhysicalResourceId: physicalId };
  }
  const { ETag, storeWritten, builds } = await claimStore(KvsArn, run);
  if (!bucket || !newBuildId || oldBuildId === newBuildId) {
    await applyUpdate(KvsArn, desired, previous, ETag);
    return { PhysicalResourceId: physicalId };
  }

  const deadline = deadlineIn(context.getRemainingTimeInMillis() - RESERVED_MS);
  try {
    await clearBuildState(bucket, newBuildId, storeWritten, deadline);
  } catch (err) {
    throw new Error(
      `Build ${newBuildId} was not made live: could not make sure that its objects are free of the ` +
        `"${BUILD_STATE_SUPERSEDED}" tag, which would let S3 expire them. Nothing was switched, and a ` +
        `retry is safe. ${String(err)}`,
    );
  }

  // The outgoing build is recorded, not tagged: a rollback returns to it.
  let replaced = builds.filter((id) => id !== newBuildId && id !== oldBuildId);
  if (oldBuildId) {
    if (storeWritten) replaced = await supersedeBuilds(bucket, replaced, storeWritten, deadline);
    replaced.push(oldBuildId);
  }

  // Nothing slow may follow the cutover: the server moves to the new build only
  // after this handler returns, and until then its HTML names the old assets.
  const { meta, ...routes } = desired;
  const entries = { ...routes, [REPLACED_BUILDS_KEY]: recordValue({ run, builds: replaced }), meta };
  // The claim's ETag: fails when a newer run has claimed the store since.
  await applyUpdate(KvsArn, entries, previous, ETag);

  return { PhysicalResourceId: physicalId };
}
