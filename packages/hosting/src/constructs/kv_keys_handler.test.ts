// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { S3Client } from '@aws-sdk/client-s3';
import { CloudFrontKeyValueStoreClient, ResourceNotFoundException } from '@aws-sdk/client-cloudfront-keyvaluestore';
import {
  batches,
  computeDiff,
  deleteDrainSet,
  activeBuildId,
  handler,
} from './kv_keys_handler.js';
import { BUILD_STATE_TAG_KEY, BUILD_STATE_SUPERSEDED } from './build_tags.js';

// Regression for the Delete-path drain bug: CloudFormation does not send
// OldResourceProperties on Delete, so the keys to drain must come from
// ResourceProperties.Entries. A previous version read OldResourceProperties →
// always empty → nothing drained → orphaned KVS keys.
describe('kv_keys_handler — deleteDrainSet', () => {
  it('drains the keys from ResourceProperties.Entries (Delete has no OldResourceProperties)', () => {
    const entries = { meta: '{"b":"x"}', r0: '[]', d0: '[]' };
    const event = {
      RequestType: 'Delete' as const,
      ResourceProperties: { KvsArn: 'arn:kvs', Entries: JSON.stringify(entries) },
      // CloudFormation does NOT include this on Delete — present here as undefined
      OldResourceProperties: undefined,
    };
    assert.deepEqual(deleteDrainSet(event), entries);
  });

  it('returns {} when there are no entries', () => {
    const event = {
      RequestType: 'Delete' as const,
      ResourceProperties: { KvsArn: 'arn:kvs', Entries: '' },
    };
    assert.deepEqual(deleteDrainSet(event), {});
  });

  it('does NOT depend on OldResourceProperties (would be the bug)', () => {
    // Even if OldResourceProperties were somehow set, the drain set is driven
    // by ResourceProperties — the only field CFN populates on Delete.
    const real = { meta: '{}', h0: '[]' };
    const event = {
      RequestType: 'Delete' as const,
      ResourceProperties: { KvsArn: 'arn:kvs', Entries: JSON.stringify(real) },
      OldResourceProperties: { Entries: '{}' },
    };
    assert.deepEqual(deleteDrainSet(event), real);
  });
});

// The route-table flip is applied via batched UpdateKeys calls. An off-by-one
// at the 50-key boundary would partial-apply the table mid-cutover and surface
// as an opaque deploy-time failure — so the pure diff + batching are unit-tested
// at the boundaries here.
describe('kv_keys_handler — computeDiff', () => {
  it('puts new + changed keys, deletes removed keys, skips unchanged', () => {
    const desired = { a: '1', b: '2-new', c: '3' }; // a unchanged, b changed, c new
    const previous = { a: '1', b: '2-old', d: '4' }; // d removed
    const { puts, deletes } = computeDiff(desired, previous);
    assert.deepEqual(
      puts.sort((x, y) => x.Key.localeCompare(y.Key)),
      [
        { Key: 'b', Value: '2-new' },
        { Key: 'c', Value: '3' },
      ],
    );
    assert.deepEqual(deletes, [{ Key: 'd' }]);
  });

  it('is a no-op when desired equals previous', () => {
    const same = { a: '1', b: '2' };
    const { puts, deletes } = computeDiff(same, { ...same });
    assert.equal(puts.length, 0);
    assert.equal(deletes.length, 0);
  });
});

describe('kv_keys_handler — batches (50-key / 3 MB boundaries)', () => {
  const mkPuts = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ Key: `k${i}`, Value: 'v' }));
  const collect = (
    puts: { Key: string; Value: string }[],
    deletes: { Key: string }[] = [],
  ) => [...batches(puts, deletes)];

  it('packs exactly 50 puts into a single batch', () => {
    const out = collect(mkPuts(50));
    assert.equal(out.length, 1);
    assert.equal(out[0].puts.length, 50);
  });

  it('splits 51 puts into 50 + 1', () => {
    const out = collect(mkPuts(51));
    assert.equal(out.length, 2);
    assert.equal(out[0].puts.length, 50);
    assert.equal(out[1].puts.length, 1);
  });

  it('counts puts AND deletes against the same 50-key ceiling (mixed crossing)', () => {
    // 30 puts + 30 deletes = 60 keys → must split (50 then 10), not one batch.
    const deletes = Array.from({ length: 30 }, (_, i) => ({ Key: `d${i}` }));
    const out = collect(mkPuts(30), deletes);
    const totalKeys = out.reduce(
      (n, b) => n + b.puts.length + b.deletes.length,
      0,
    );
    assert.equal(totalKeys, 60); // nothing dropped
    assert.ok(
      out.every((b) => b.puts.length + b.deletes.length <= 50),
      'no batch exceeds the 50-key ceiling',
    );
    assert.equal(out.length, 2);
  });

  it('flushes on the 3 MB byte ceiling before the key ceiling', () => {
    // Two ~2 MB puts (4 MB total) must land in separate batches even though
    // they are only 2 keys — the byte ceiling trips first.
    const big = 'x'.repeat(2 * 1024 * 1024);
    const out = collect([
      { Key: 'a', Value: big },
      { Key: 'b', Value: big },
    ]);
    assert.equal(out.length, 2);
  });

  it('yields nothing for an empty diff (no-op path)', () => {
    assert.equal(collect([], []).length, 0);
  });
});

// #480: the supersede-tagging at cutover keys off `activeBuildId`, which
// extracts the live buildId (`meta.b`) from the stringified entries map. The
// handler tags the OLD build superseded only when old !== new — so correct
// extraction is what guarantees the live build is never tagged (never expired).
describe('kv_keys_handler — activeBuildId (#480)', () => {
  const entriesJson = (b: string): string =>
    JSON.stringify({ r0: '[]', meta: JSON.stringify({ b, bp: '/', v: 1 }) });

  it('extracts meta.b from a stringified entries map', () => {
    assert.equal(activeBuildId(entriesJson('ms2z0nnb-6eec9615')), 'ms2z0nnb-6eec9615');
  });

  it('returns undefined for undefined / empty input', () => {
    assert.equal(activeBuildId(undefined), undefined);
    assert.equal(activeBuildId(''), undefined);
  });

  it('returns undefined when there is no meta key', () => {
    assert.equal(activeBuildId(JSON.stringify({ r0: '[]' })), undefined);
  });

  it('returns undefined when meta has no b', () => {
    assert.equal(activeBuildId(JSON.stringify({ meta: JSON.stringify({ bp: '/' }) })), undefined);
  });

  it('returns undefined on malformed JSON (never throws)', () => {
    assert.equal(activeBuildId('not json'), undefined);
    assert.equal(activeBuildId(JSON.stringify({ meta: 'not json' })), undefined);
  });

  it('distinguishes old vs new build so only a real cutover triggers tagging', () => {
    const oldB = activeBuildId(entriesJson('old-1111'));
    const newB = activeBuildId(entriesJson('new-2222'));
    assert.notEqual(oldB, newB);
    // Same build on both sides → no cutover → handler must not tag.
    assert.equal(activeBuildId(entriesJson('same-3333')), activeBuildId(entriesJson('same-3333')));
  });
});

// #480: an object of the live build must never carry the superseded tag, and
// tagging replaced builds must never fail or block a deploy.
describe('kv_keys_handler — build-state tags across deploys (#480)', () => {
  const entriesJson = (b: string): string =>
    JSON.stringify({ r0: '[]', meta: JSON.stringify({ b, bp: '/', v: 1 }) });

  type Input = Record<string, string & number>;
  type Call = { name: string; Key?: string };

  /** S3 and the key value store, with one clock in seconds. */
  const install = () => {
    const objects = new Map<string, { at: number; tagged: boolean }>();
    const calls: Call[] = [];
    let version = 0;
    const site = {
      now: 1000,
      storeWritten: 0,
      hideStoreTime: false,
      keys: new Map<string, string>(),
      requests: [] as string[][],
      getKeyFailures: 0,
      get recorded(): string[] {
        return JSON.parse(site.keys.get('replaced-builds') ?? '{"builds":[]}').builds;
      },
      record(builds: string[], run = 0) {
        site.keys.set('replaced-builds', JSON.stringify({ run, builds }));
      },
      /** Runs before the store answers a describe call, and can hold it. */
      onDescribe: (): Promise<void> | void => {},
      /** Runs before the store answers a read of the record, and can hold it. */
      onGetKey: (): Promise<void> | void => {},
      /** Runs before the store handles a write. */
      onUpdate: (): void => {},
      /** The switch of a released handler: no record, no start time. */
      releasedHandlerWrites(meta: string) {
        site.keys.set('meta', meta);
        site.storeWritten = site.now;
        version++;
      },
      /** What another run does to the store when it claims it. */
      claimByOther(builds: string[], run = 0) {
        site.record(builds, run);
        site.storeWritten = site.now;
        version++;
      },
      get live(): string | undefined {
        return JSON.parse(site.keys.get('meta') ?? '{}').b;
      },
      objects,
      calls,
      /** Throws to fail a call, or holds it until the promise settles. */
      onS3: (_call: Call): Promise<void> | void => {},
      upload(build: string, files: number | string[]) {
        site.now += 10;
        const names = typeof files === 'number' ? Array.from({ length: files }, (_, i) => `f${String(i).padStart(6, '0')}`) : files;
        for (const name of names) objects.set(`builds/${build}/${name}`, { at: site.now, tagged: false });
      },
      of: (build: string) => [...objects].filter(([key]) => key.startsWith(`builds/${build}/`)).map(([, o]) => o),
      tagged: (build: string) => site.of(build).filter((o) => o.tagged).length,
      count: (name: string) => calls.filter((c) => c.name === name).length,
      async run(oldBuild: string | undefined, newBuild: string, remainingMs = 300_000, routes: Record<string, string> = {}) {
        site.now += 10;
        calls.length = 0;
        site.requests = [];
        const end = Date.now() + remainingMs;
        await handler(
          {
            RequestType: 'Update',
            ResourceProperties: { KvsArn: 'arn:kvs/store-1', BucketName: 'hosting-bucket', Entries: JSON.stringify({ ...routes, ...JSON.parse(entriesJson(newBuild)) }) },
            OldResourceProperties: { Entries: oldBuild === undefined ? '{}' : entriesJson(oldBuild) },
          },
          { getRemainingTimeInMillis: () => end - Date.now() },
        );
      },
      /** A deploy, or the rollback of one: both upload before the handler runs. */
      async deploy(oldBuild: string, newBuild: string, files: number | string[]) {
        site.upload(newBuild, files);
        await site.run(oldBuild, newBuild);
        assert.equal(site.live, newBuild);
        assert.equal(site.tagged(newBuild), 0, `live build ${newBuild} has superseded objects`);
      },
    };
    mock.method(
      CloudFrontKeyValueStoreClient.prototype,
      'send',
      async (cmd: {
        constructor: { name: string };
        input: { Key?: string; IfMatch?: string; Puts?: { Key: string; Value: string }[]; Deletes?: { Key: string }[] };
      }) => {
        const { name } = cmd.constructor;
        const { Key = '', IfMatch, Puts = [], Deletes = [] } = cmd.input;
        calls.push({ name });
        if (name === 'GetKeyCommand') {
          await site.onGetKey();
          if (site.getKeyFailures-- > 0) throw new Error('AccessDenied');
          const Value = site.keys.get(Key);
          if (Value === undefined) throw new ResourceNotFoundException({ message: 'no key', $metadata: {} });
          return { Value };
        }
        if (name === 'UpdateKeysCommand') {
          site.onUpdate();
          if (IfMatch !== `e${version}`) {
            throw Object.assign(new Error('Pre-Condition failed'), { name: 'ValidationException' });
          }
          site.requests.push(Puts.map((p) => p.Key));
          for (const p of Puts) site.keys.set(p.Key, p.Value);
          for (const d of Deletes) site.keys.delete(d.Key);
          site.storeWritten = site.now;
          return { ETag: `e${++version}` };
        }
        await site.onDescribe();
        return { ETag: `e${version}`, LastModified: site.hideStoreTime ? undefined : new Date(site.storeWritten * 1000) };
      },
    );
    mock.method(
      S3Client.prototype,
      'send',
      async (cmd: { constructor: { name: string }; input: Input }, { abortSignal }: { abortSignal: AbortSignal }) => {
        const { name } = cmd.constructor;
        const { Key, Prefix = '', ContinuationToken = '' } = cmd.input;
        const call = { name, Key };
        calls.push(call);
        const answer = async () => {
          await site.onS3(call);
          if (name === 'ListObjectsV2Command') {
            const from = [...objects.keys()].filter((k) => k.startsWith(Prefix) && k > ContinuationToken).sort();
            const page = from.slice(0, 1000);
            return {
              Contents: page.map((k) => ({ Key: k, LastModified: new Date((objects.get(k)?.at ?? 0) * 1000) })),
              NextContinuationToken: from.length > page.length ? page.at(-1) : undefined,
            };
          }
          const object = objects.get(Key);
          assert.ok(object, `${Key} exists`);
          object.tagged = name === 'PutObjectTaggingCommand';
          return {};
        };
        // An abort only ends the client's wait: S3 can still apply the request
        // later, to the version that is current by then.
        return Promise.race([
          answer(),
          new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })),
        ]);
      },
    );
    mock.method(console, 'warn', () => {});
    return site;
  };

  afterEach(() => mock.restoreAll());

  const assertOnlyReads = (site: ReturnType<typeof install>): void =>
    assert.deepEqual([...new Set(site.calls.map((c) => c.name))].sort(), ['DescribeKeyValueStoreCommand', 'GetKeyCommand']);

  it('updates and rolls back a 12,000-object build without a tagging call', async () => {
    const site = install();
    await site.deploy('', 'a', 12_000);
    for (const [from, to] of [['a', 'b'], ['b', 'a']]) {
      await site.deploy(from, to, 12_000);
      assert.equal(site.calls.filter((c) => c.name.includes('Tagging')).length, 0);
    }
  });

  it('A -> B -> C: tags A at C, never at B, and B not at C', async () => {
    const site = install();
    await site.deploy('', 'a', 2_500);
    await site.deploy('a', 'b', 3);
    assert.equal(site.tagged('a'), 0, 'a rollback returns to it');
    assert.deepEqual(site.recorded, ['a']);
    await site.deploy('b', 'c', 3);
    assert.equal(site.tagged('a'), 2_500);
    assert.equal(site.tagged('b'), 0);
    assert.deepEqual(site.recorded, ['b']);
  });

  it('records the build that a rollback replaced, and not the one it made live', async () => {
    const site = install();
    await site.deploy('', 'a', 3);
    await site.deploy('a', 'b', 3);
    await site.deploy('b', 'a', 3);
    assert.deepEqual(site.recorded, ['b']);
    await site.deploy('a', 'c', 3);
    assert.equal(site.tagged('b'), 3);
    assert.equal(site.tagged('a'), 0);
  });

  it('leaves builds alone that no deploy replaced, and ids that only share a prefix', async () => {
    const site = install();
    site.upload('v1-old', 3);
    await site.deploy('', 'v1', 3);
    await site.deploy('v1', 'v1-new', 3);
    await site.deploy('v1-new', 'v2', 3);
    assert.equal(site.tagged('v1'), 3);
    assert.equal(site.tagged('v1-old') + site.tagged('v1-new'), 0);
  });

  it('untags what a superseded build kept when its id is deployed again', async () => {
    const site = install();
    await site.deploy('', 'a', ['index.html', 'old.js']);
    await site.deploy('a', 'b', 3);
    await site.deploy('b', 'c', 3);
    assert.equal(site.tagged('a'), 2);
    await site.deploy('c', 'a', ['index.html']);
    assert.equal(site.count('DeleteObjectTaggingCommand'), 1, 'only the object that was not uploaded again');
  });

  it('finds the tags also when nothing was uploaded again', async () => {
    const site = install();
    await site.deploy('', 'a', 3);
    await site.deploy('a', 'b', 3);
    await site.deploy('b', 'c', 3);
    await site.run('c', 'a');
    assert.equal(site.live, 'a');
    assert.equal(site.tagged('a'), 0);
  });

  it('untags an object from the same second as the store write', async () => {
    const site = install();
    site.objects.set('builds/b/same', { at: 1000, tagged: true });
    site.objects.set('builds/b/newer', { at: 1001, tagged: false });
    site.storeWritten = 1000;
    await site.run('a', 'b');
    assert.deepEqual(
      site.calls.filter((c) => c.name === 'DeleteObjectTaggingCommand').map((c) => c.Key),
      ['builds/b/same'],
    );
  });

  it('tags up to the second of the store write and nothing newer, which later deploys would take for untagged', async () => {
    const site = install();
    site.record(['x']);
    site.objects.set('builds/x/same', { at: 1000, tagged: false });
    site.objects.set('builds/x/newer', { at: 1001, tagged: false });
    site.storeWritten = 1000;
    await site.run('a', 'b');
    assert.equal(site.objects.get('builds/x/same')?.tagged, true);
    assert.equal(site.objects.get('builds/x/newer')?.tagged, false);
  });

  it('does not switch the store after the rollback of a cancelled update did', async () => {
    const site = install();
    const { run, release } = await holdOneTag(site);
    site.onS3 = () => {};
    await site.deploy('c', 'b', 3);
    release();
    await assert.rejects(run, /Pre-Condition failed/);
    assert.equal(site.live, 'b');
  });

  it('lets the rollback win when the run of the cancelled update ends first', async () => {
    const site = install();
    const cancelled = await holdOneTag(site);
    let finishRollback = (): void => {};
    const rollbackHeld = new Promise<void>((resolve) => (finishRollback = resolve));
    const rollbackTags = new Promise<void>((resolve) => {
      site.onS3 = ({ name }) => {
        if (name !== 'PutObjectTaggingCommand') return;
        resolve();
        return rollbackHeld;
      };
    });
    const rollback = site.deploy('c', 'b', 3);
    await rollbackTags;
    cancelled.release();
    await assert.rejects(cancelled.run, /Pre-Condition failed/);
    finishRollback();
    await rollback;
    assert.deepEqual(site.recorded, ['c']);
  });

  it('claims again after a lost claim, with the record and the store time of the claim that won', async () => {
    const site = install();
    site.upload('x', 2);
    site.objects.set('builds/b/late', { at: site.now + 5, tagged: true });
    site.onUpdate = () => {
      site.onUpdate = () => {};
      site.claimByOther(['x']);
    };
    await site.run('a', 'b');
    assert.equal(site.live, 'b');
    assert.equal(site.tagged('b'), 0);
    assert.equal(site.tagged('x'), 2);
  });

  for (const when of ['before it starts', 'while it claims']) {
    it(`stops before any S3 call when a newer run claimed the store ${when}`, async () => {
      const site = install();
      await site.deploy('', 'a', 3);
      const claimByNewer = () => {
        site.onUpdate = () => {};
        site.claimByOther([], Date.now() + 60_000);
      };
      if (when === 'before it starts') claimByNewer();
      else site.onUpdate = claimByNewer;
      await assert.rejects(site.run('a', 'b'), /newer deploy or rollback/);
      assert.equal(site.live, 'a');
      assert.ok(site.calls.every(({ name }) => /KeyValueStore|GetKey|UpdateKeys/.test(name)));
    });
  }

  it('makes no call after the cutover, which the new server waits for', async () => {
    const site = install();
    await site.deploy('', 'a', 3);
    await site.deploy('a', 'b', 3);
    await site.deploy('b', 'c', 3);
    assert.equal(site.tagged('a'), 3);
    assert.equal(site.count('UpdateKeysCommand'), 2, 'the claim and the cutover');
    assert.equal(site.calls.at(-1)?.name, 'UpdateKeysCommand');
  });

  it('needs no tagging call after a deploy that failed between its uploads and the handler', async () => {
    const site = install();
    await site.deploy('', 'a', 3);
    await site.deploy('a', 'b', 3);
    site.upload('failed', 3);
    // The rollback uploads `b` again. The store never changed, so the handler does not run.
    site.upload('b', 3);
    await site.deploy('b', 'a', 3);
    assert.equal(site.calls.filter((c) => c.name.includes('Tagging')).length, 0);
  });

  it('without a store time, untags the whole incoming build and tags nothing', async () => {
    const site = install();
    site.record(['x']);
    site.upload('x', 2);
    site.hideStoreTime = true;
    await site.deploy('a', 'b', 5);
    assert.equal(site.count('DeleteObjectTaggingCommand'), 5);
    assert.equal(site.count('PutObjectTaggingCommand'), 0);
    assert.deepEqual(site.recorded, ['x', 'a']);
  });

  it('tags nothing when the outgoing build is unknown', async () => {
    const site = install();
    site.record(['x']);
    site.upload('x', 2);
    await site.run(undefined, 'b');
    assert.equal(site.live, 'b');
    assert.equal(site.count('PutObjectTaggingCommand'), 0);
  });

  for (const value of ['not json', 'null', '{"a":1}', '["x"]', '{"run":"1","builds":["x"]}', '{"run":1,"builds":["x",1]}']) {
    it(`stops before any write or S3 call when the record is ${value}`, async () => {
      const site = install();
      site.keys.set('replaced-builds', value);
      await assert.rejects(site.run('a', 'b'), /"replaced-builds".*Nothing was switched, and a retry is safe/);
      assertOnlyReads(site);
      assert.equal(site.count('GetKeyCommand'), 1, 'no retry');
    });
  }

  /** Runs `work` with a clock that moves by itself. Returns how long it took on that clock. */
  const onFastClock = async (work: () => Promise<unknown>): Promise<number> => {
    const start = Date.now();
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
    try {
      let done = false;
      const working = work().finally(() => (done = true));
      working.catch(() => {});
      while (!done) {
        mock.timers.tick(1_000);
        await new Promise(setImmediate);
      }
      await working;
      return Date.now() - start;
    } finally {
      mock.timers.reset();
    }
  };

  it('waits for a record it may not read yet, and claims with the ETag read last', async () => {
    const site = install();
    site.upload('x', 2);
    site.record(['x']);
    site.getKeyFailures = 3;
    site.onDescribe = () => {
      if (site.getKeyFailures === 1) site.claimByOther(['x']);
    };
    await onFastClock(() => site.deploy('a', 'b', 2));
    assert.equal(site.tagged('x'), 2);
    assert.deepEqual(site.recorded, ['a']);
    assert.equal(site.count('UpdateKeysCommand'), 2, 'no claim with an older ETag');
  });

  it('stops before any write or S3 call when it may never read the record', async () => {
    const site = install();
    site.record(['x']);
    site.getKeyFailures = Number.POSITIVE_INFINITY;
    const waited = await onFastClock(() =>
      assert.rejects(site.run('a', 'b'), /"replaced-builds".*Nothing was switched, and a retry is safe.*AccessDenied/),
    );
    assert.ok(waited >= 28_000 && waited <= 30_000, `waited ${waited} ms`);
    assertOnlyReads(site);
  });

  for (const failures of [1, Number.POSITIVE_INFINITY]) {
    it(`writes nothing from an old run that is denied ${failures} reads after the rollback switched`, async () => {
      const site = install();
      await site.deploy('', 'a', 3);
      await onFastClock(async () => {
        let release = (): void => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        site.onDescribe = () => held;
        const cancelled = site.run('a', 'b');
        cancelled.catch(() => {});
        site.onDescribe = () => {};
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        await site.deploy('b', 'a', 3);
        const keys = new Map(site.keys);
        site.getKeyFailures = failures;
        release();
        await assert.rejects(cancelled, failures === 1 ? /newer deploy or rollback/ : /Nothing was switched/);
        assert.deepEqual(site.keys, keys);
      });
      assert.equal(site.live, 'a');
    });
  }

  for (const slow of ['onDescribe', 'onGetKey'] as const) {
    it(`does not claim when a retry answers late, after a released handler rolled back (${slow})`, async () => {
      const site = install();
      const meta = JSON.stringify({ b: 'a' });
      site.keys.set('meta', meta);
      site.upload('b', 3);
      site.getKeyFailures = 1;
      let reads = 0;
      site[slow] = async () => {
        if (++reads !== 2) return;
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        site.releasedHandlerWrites(meta);
      };
      await onFastClock(() => assert.rejects(site.run('a', 'b'), /Nothing was switched, and a retry is safe/));
      assert.equal(reads, 2);
      assertOnlyReads(site);
      assert.deepEqual([...site.keys], [['meta', meta]]);
    });
  }

  it('drops the oldest ids when the record is full', async () => {
    const site = install();
    const ids = Array.from({ length: 15 }, (_, i) => String(i).padStart(64, '0'));
    site.record(ids.slice(1));
    site.onS3 = ({ name }) => {
      if (name === 'ListObjectsV2Command' && site.count(name) > 1) throw new Error('SlowDown');
    };
    await site.deploy('a'.repeat(64), 'b', 2);
    assert.deepEqual(site.recorded, [...ids.slice(2), 'a'.repeat(64)]);
    assert.ok((site.keys.get('replaced-builds') ?? '').length <= 1024);
  });

  // 47 to 50 routes put the record and `meta` on both sides of the 50-key limit.
  for (const routes of [0, 46, 47, 48, 49, 50, 120]) {
    it(`writes the record and meta in one request with ${routes} more keys`, async () => {
      const site = install();
      await site.run('a', 'b', 300_000, Object.fromEntries(Array.from({ length: routes }, (_, i) => [`x${i}`, 'v'])));
      const [claim, ...requests] = site.requests;
      assert.deepEqual(claim, ['replaced-builds']);
      const withMeta = requests.filter((keys) => keys.includes('meta'));
      assert.equal(withMeta.length, 1);
      assert.ok(withMeta[0].includes('replaced-builds'));
      assert.ok(requests.every((keys) => keys.length <= 50));
      assert.equal(requests.length, Math.ceil((routes + 2) / 50), 'no request more than needed');
    });
  }

  it('fails before the cutover when the incoming build cannot be untagged, and a retry works', async () => {
    const site = install();
    await site.deploy('', 'a', 3);
    site.objects.set('builds/b/index.html', { at: 1, tagged: true });
    site.onS3 = ({ name }) => {
      if (name === 'DeleteObjectTaggingCommand') throw new Error('SlowDown');
    };
    await assert.rejects(site.run('a', 'b'), /Build b was not made live.*Nothing was switched, and a retry is safe.*SlowDown/);
    assert.equal(site.live, 'a');
    assert.equal(site.count('UpdateKeysCommand'), 1, 'only the claim');
    site.onS3 = () => {};
    await site.run('a', 'b');
    assert.equal(site.live, 'b');
    assert.equal(site.tagged('b'), 0);
  });

  it('fails before the cutover when untagging reaches the deadline', async () => {
    const site = install();
    for (let i = 0; i < 500; i++) site.objects.set(`builds/b/${i}`, { at: 1, tagged: true });
    site.onS3 = ({ name }) => (name === 'DeleteObjectTaggingCommand' ? sleep(100) : undefined);
    site.storeWritten = 500;
    await assert.rejects(site.run('a', 'b', 30_050), /Nothing was switched/);
    assert.equal(site.count('UpdateKeysCommand'), 1, 'only the claim');
    assert.equal(site.count('DeleteObjectTaggingCommand'), 50, 'starts no request after the deadline');
  });

  it('keeps the deploy when tagging fails, and the next deploy tries again', async () => {
    const site = install();
    await site.deploy('', 'a', 3);
    await site.deploy('a', 'b', 3);
    site.onS3 = ({ name }) => {
      if (name === 'PutObjectTaggingCommand') throw new Error('SlowDown');
    };
    await site.deploy('b', 'c', 3);
    assert.deepEqual(site.recorded, ['a', 'b']);
    site.onS3 = () => {};
    await site.deploy('c', 'd', 3);
    assert.equal(site.tagged('a') + site.tagged('b'), 6);
    assert.deepEqual(site.recorded, ['c']);
  });

  it('stops tagging at the deadline, and untags the partly tagged build when it goes live again', async () => {
    const site = install();
    await site.deploy('', 'a', 5_000);
    await site.deploy('a', 'b', 3);
    site.onS3 = ({ name }) => (name === 'PutObjectTaggingCommand' ? sleep(20) : undefined);
    site.upload('c', 3);
    await site.run('b', 'c', 30_200);
    assert.equal(site.live, 'c');
    assert.ok(site.tagged('a') > 0 && site.tagged('a') < 5_000);
    assert.deepEqual(site.recorded, ['a', 'b']);
    site.onS3 = () => {};
    await site.run('c', 'a');
    assert.equal(site.live, 'a');
    assert.equal(site.tagged('a'), 0);
    assert.deepEqual(site.recorded, ['c']);
  });

  /** Deploys `c` with one tag request of `a` held back. */
  const holdOneTag = async (site: ReturnType<typeof install>, remainingMs?: number) => {
    await site.deploy('', 'a', 3);
    await site.deploy('a', 'b', 3);
    let release = (): void => {};
    let start = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (start = resolve));
    site.onS3 = ({ name, Key }) => {
      if (name !== 'PutObjectTaggingCommand' || Key !== 'builds/a/f000000') return;
      start();
      return held;
    };
    site.upload('c', 3);
    const run = site.run('b', 'c', remainingMs);
    await started;
    return { run, release };
  };

  it('does not return at the deadline while a tag request is in flight', async () => {
    const site = install();
    const { run, release } = await holdOneTag(site, 30_050);
    let returned = false;
    const done = run.then(() => (returned = true));
    await sleep(150);
    assert.equal(returned, false);
    release();
    await done;
    assert.equal(site.live, 'c');
  });

  /** Deploys `c`, whose run is cut off while S3 still has one tag request of `a`. */
  const cutOffOneTag = async (site: ReturnType<typeof install>) => {
    const { run, release } = await holdOneTag(site, 30_050);
    // Only the wait for the request in flight, not the rest of the Lambda's time.
    await Promise.race([run, sleep(10_000).then(() => assert.fail('still waiting'))]);
    assert.equal(site.live, 'c');
    assert.deepEqual(site.recorded, ['a', 'b']);
    site.onS3 = () => {};
    return async () => {
      const object = site.objects.get('builds/a/f000000');
      assert.ok(object);
      object.tagged = false;
      release();
      await sleep(10);
      assert.equal(object.tagged, true, 'the late tag landed');
    };
  };

  it('leaves the old and the new build untagged when a late tag lands after the rollback', async () => {
    const site = install();
    const landLateTag = await cutOffOneTag(site);
    await site.deploy('c', 'b', 3);
    await landLateTag();
    assert.equal(site.tagged('b'), 0);
    assert.equal(site.tagged('c'), 0);
  });

  it('untags a late tag when that build is deployed again with no file uploaded', async () => {
    const site = install();
    const landLateTag = await cutOffOneTag(site);
    await landLateTag();
    await site.deploy('c', 'a', []);
  });

  it('makes no tagging call and keeps the record when the build stays the same', async () => {
    const site = install();
    site.record(['x']);
    site.upload('x', 2);
    await site.run('a', 'a', 300_000, { r1: 'new' });
    assert.ok(site.keys.has('r1'));
    assert.equal(site.calls.filter((c) => c.name.includes('Tagging')).length, 0);
    assert.deepEqual(site.recorded, ['x']);
  });

  for (const RequestType of ['Create', 'Delete'] as const) {
    it(`makes no S3 call on ${RequestType}`, async () => {
      const site = install();
      await handler(
        { RequestType, ResourceProperties: { KvsArn: 'arn:kvs/store-1', BucketName: 'b', Entries: entriesJson('a') } },
        { getRemainingTimeInMillis: () => 300_000 },
      );
      assert.ok(site.calls.every((c) => /KeyValueStore|UpdateKeys/.test(c.name)));
    });
  }
});
