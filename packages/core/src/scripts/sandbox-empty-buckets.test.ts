// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, mock } from 'node:test';
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { S3Client } from '@aws-sdk/client-s3';

import {
	type DestroyRetryDeps,
	destroyRetryClients,
	edgeStacksBlockedByReplicas,
	emptyBucket,
	emptyUndeletedBuckets,
	runDestroyWithRetries,
	toDeleteObjects,
	topLevelStackNodes,
} from './sandbox.js';

// The teardown bucket-emptying must delete BOTH live versions and delete
// markers — a versioned bucket left with either still blocks `cdk destroy`.
// This is the exact combination that, done wrong, silently no-ops.
describe('toDeleteObjects', () => {
	it('combines versions and delete markers', () => {
		const out = toDeleteObjects({
			Versions: [
				{ Key: 'a', VersionId: 'v1' },
				{ Key: 'b', VersionId: 'v2' },
			],
			DeleteMarkers: [{ Key: 'a', VersionId: 'dm1' }],
		});
		assert.deepStrictEqual(out, [
			{ Key: 'a', VersionId: 'v1' },
			{ Key: 'b', VersionId: 'v2' },
			{ Key: 'a', VersionId: 'dm1' },
		]);
	});

	it('returns [] for an empty bucket (no Versions/DeleteMarkers keys)', () => {
		assert.deepStrictEqual(toDeleteObjects({}), []);
	});

	it('tolerates only versions or only delete markers', () => {
		assert.deepStrictEqual(toDeleteObjects({ Versions: [{ Key: 'x', VersionId: 'v' }] }), [
			{ Key: 'x', VersionId: 'v' },
		]);
		assert.deepStrictEqual(toDeleteObjects({ DeleteMarkers: [{ Key: 'y', VersionId: 'd' }] }), [
			{ Key: 'y', VersionId: 'd' },
		]);
	});

	it('drops entries without a Key rather than emitting a bad DeleteObjects payload', () => {
		assert.deepStrictEqual(toDeleteObjects({ Versions: [{ VersionId: 'orphan' }] }), []);
	});
});

// A fake AWS client: routes on the command class name and returns queued/canned
// responses. Cast to the real client type — this is test plumbing, not customer code.
type Send = (cmd: { constructor: { name: string }; input: any }) => Promise<any>;

describe('emptyBucket', () => {
	it('deletes versions + markers, re-lists, and stops when empty', async () => {
		let lists = 0;
		const deletePayloads: unknown[] = [];
		const send: Send = async (cmd) => {
			if (cmd.constructor.name === 'ListObjectVersionsCommand') {
				lists++;
				return lists === 1
					? { Versions: [{ Key: 'a', VersionId: 'v1' }], DeleteMarkers: [{ Key: 'a', VersionId: 'd1' }] }
					: {};
			}
			if (cmd.constructor.name === 'DeleteObjectsCommand') {
				deletePayloads.push(cmd.input.Delete.Objects);
				return {};
			}
			throw new Error(`unexpected ${cmd.constructor.name}`);
		};
		await emptyBucket({ send } as unknown as S3Client, 'bucket');
		assert.strictEqual(lists, 2); // listed, deleted, re-listed → empty
		assert.deepStrictEqual(deletePayloads, [
			[
				{ Key: 'a', VersionId: 'v1' },
				{ Key: 'a', VersionId: 'd1' },
			],
		]);
	});

	it('stops (no infinite loop) when DeleteObjects reports Errors', async () => {
		let lists = 0;
		let deletes = 0;
		const send: Send = async (cmd) => {
			if (cmd.constructor.name === 'ListObjectVersionsCommand') {
				lists++;
				return { Versions: [{ Key: 'locked', VersionId: 'v1' }] };
			}
			if (cmd.constructor.name === 'DeleteObjectsCommand') {
				deletes++;
				return { Errors: [{ Key: 'locked', Code: 'AccessDenied' }] };
			}
			throw new Error(`unexpected ${cmd.constructor.name}`);
		};
		await emptyBucket({ send } as unknown as S3Client, 'bucket');
		assert.strictEqual(lists, 1); // did NOT re-list after Errors
		assert.strictEqual(deletes, 1);
	});

	it('names the expected bucket owner on the list and on the delete, and only when one is given', async () => {
		const owners = async (expectedBucketOwner?: string) => {
			const seen: Array<[string, unknown]> = [];
			let lists = 0;
			const send: Send = async (cmd) => {
				seen.push([cmd.constructor.name, cmd.input.ExpectedBucketOwner]);
				if (cmd.constructor.name === 'ListObjectVersionsCommand') return ++lists === 1 ? { Versions: [{ Key: 'a', VersionId: 'v1' }] } : {};
				return {};
			};
			await emptyBucket({ send } as unknown as S3Client, 'bucket', expectedBucketOwner);
			return seen;
		};
		// A bucket name is global: with the owner, S3 refuses a bucket of the same name in another account.
		assert.deepStrictEqual(await owners('111111111111'), [
			['ListObjectVersionsCommand', '111111111111'],
			['DeleteObjectsCommand', '111111111111'],
			['ListObjectVersionsCommand', '111111111111'],
		]);
		assert.deepStrictEqual(await owners(), [
			['ListObjectVersionsCommand', undefined],
			['DeleteObjectsCommand', undefined],
			['ListObjectVersionsCommand', undefined],
		]);
	});
});

describe('emptyUndeletedBuckets', () => {
	it('returns only the buckets it emptied completely', async () => {
		const failed = (bucket: string) => ({
			EventId: bucket,
			ResourceType: 'AWS::S3::Bucket',
			ResourceStatus: 'DELETE_FAILED',
			PhysicalResourceId: bucket,
			ResourceStatusReason: 'The bucket you tried to delete is not empty',
			ClientRequestToken: 'delete',
		});
		const StackEvents = [
			...['emptied', 'locked', 'denied'].map(failed),
			{
				EventId: 'start',
				ResourceType: 'AWS::CloudFormation::Stack',
				LogicalResourceId: 'stackA',
				ResourceStatus: 'DELETE_IN_PROGRESS',
				ClientRequestToken: 'delete',
			},
			{ EventId: 'before' },
		];
		const deleted = new Set<string>();
		const send: Send = async (cmd) => {
			const { Bucket } = cmd.input;
			if (Bucket === 'denied') throw new Error('Access Denied');
			if (cmd.constructor.name === 'ListObjectVersionsCommand') {
				return deleted.has(Bucket) ? {} : { Versions: [{ Key: 'a', VersionId: 'v1' }, { Key: 'b', VersionId: 'v1' }] };
			}
			// One of the two objects of `locked` is deleted.
			if (Bucket === 'locked') return { Errors: [{ Key: 'b', Code: 'AccessDenied' }] };
			deleted.add(Bucket);
			return {};
		};
		const warn = mock.method(console, 'warn', () => {});
		try {
			const emptied = await emptyUndeletedBuckets(
				[{ stackName: 'stackA' }],
				new Map([['/stackA', 'before']]),
				{ cfnFor: () => ({ send: async () => ({ StackEvents }) }) as unknown as CloudFormationClient, s3: { send } as unknown as S3Client },
				'111111111111',
			);
			assert.deepStrictEqual(emptied, ['emptied']);
		} finally {
			warn.mock.restore();
		}
	});
});

// The sev2 fix is the wiring: on a destroy failure, buckets get emptied BEFORE
// the retry. runDestroyWithRetries takes its side effects as deps so we can
// exercise that ordering without spawning cdk.
describe('runDestroyWithRetries', () => {
	it('empties buckets before retrying a failed destroy', async () => {
		const events: string[] = [];
		let attempts = 0;
		await runDestroyWithRetries({
			runDestroy: () => {
				attempts++;
				events.push(`destroy#${attempts}`);
				if (attempts === 1) throw new Error('bucket not empty');
			},
			listStacks: () => {
				events.push('list');
				return [{ stackName: 'stackA' }, { stackName: 'stackB', region: 'us-east-1' }];
			},
			emptyBuckets: async (stacks) => {
				events.push(`empty:${stacks.map((st) => st.stackName).join(',')}`);
				return [];
			},
			sleep: async () => {
				events.push('sleep');
			},
			retryDelays: [1],
		});
		assert.strictEqual(attempts, 2);
		// buckets emptied (with the resolved stack names) before the retry destroy
		assert.deepStrictEqual(events, ['destroy#1', 'list', 'empty:stackA,stackB', 'sleep', 'destroy#2']);
	});

	it('lists the stacks again while the list is empty (a failed synth leaves no assembly)', async () => {
		let attempts = 0;
		let lists = 0;
		const emptied: string[] = [];
		await runDestroyWithRetries({
			runDestroy: () => {
				attempts++;
				if (attempts < 3) throw new Error('failed');
			},
			listStacks: () => {
				lists++;
				return lists === 1 ? [] : [{ stackName: 'stackA' }];
			},
			emptyBuckets: async (stacks) => {
				emptied.push(stacks.map((st) => st.stackName).join(','));
				return [];
			},
			sleep: async () => {},
			retryDelays: [1, 1],
		});
		assert.strictEqual(lists, 2); // empty once, then resolved and kept
		assert.deepStrictEqual(emptied, ['stackA']);
	});

	it('does not empty or sleep when the first destroy succeeds', async () => {
		let emptied = false;
		let slept = false;
		let listed = false;
		await runDestroyWithRetries({
			runDestroy: () => {},
			listStacks: () => {
				listed = true;
				return [];
			},
			emptyBuckets: async () => {
				emptied = true;
				return [];
			},
			sleep: async () => {
				slept = true;
			},
		});
		assert.strictEqual(emptied, false);
		assert.strictEqual(slept, false);
		assert.strictEqual(listed, false);
	});

	it('throws after exhausting retries', async () => {
		let attempts = 0;
		await assert.rejects(
			runDestroyWithRetries({
				runDestroy: () => {
					attempts++;
					throw new Error('still failing');
				},
				listStacks: () => [],
				emptyBuckets: async () => [],
				sleep: async () => {},
				retryDelays: [1, 1],
			}),
			/still failing/,
		);
		assert.strictEqual(attempts, 3); // initial attempt + 2 retries
	});

	it('logs the default "Sandbox" label on success when none is given', async () => {
		const logs: string[] = [];
		const orig = console.log;
		console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
		try {
			await runDestroyWithRetries({
				runDestroy: () => {},
				listStacks: () => [],
				emptyBuckets: async () => [],
				sleep: async () => {},
			});
		} finally {
			console.log = orig;
		}
		assert.ok(logs.some((l) => l.includes('✅ Sandbox destroyed!')), logs.join('\n'));
	});

	it('logs a custom successLabel (production path reuse)', async () => {
		const logs: string[] = [];
		const orig = console.log;
		console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
		try {
			await runDestroyWithRetries({
				runDestroy: () => {},
				listStacks: () => [],
				emptyBuckets: async () => [],
				sleep: async () => {},
				successLabel: 'Production stack',
			});
		} finally {
			console.log = orig;
		}
		assert.ok(logs.some((l) => l.includes('✅ Production stack destroyed!')), logs.join('\n'));
		assert.ok(!logs.some((l) => l.includes('Sandbox')), 'must not log the sandbox label for a production destroy');
	});
});

// CloudFormation tries a bucket only once the buckets that depend on it are gone, so of a chain
// of full buckets each attempt reports, and each retry can empty, only the next one.
describe('runDestroyWithRetries with full buckets', () => {
	/** Destroys a stack that `blockers(attempt)` keeps from being deleted; the bucket step empties what it returns. */
	async function destroy(blockers: (attempt: number) => string[] | undefined, extra: Partial<DestroyRetryDeps> = {}) {
		let attempts = 0;
		const sleeps: number[] = [];
		const error = mock.method(console, 'error', () => {});
		let failed = false;
		try {
			await runDestroyWithRetries({
				runDestroy: () => {
					attempts++;
					// Ends a loop that would never stop.
					if (attempts <= 20 && blockers(attempts)) throw new Error('delete failed');
				},
				listStacks: () => [{ stackName: 'stackA' }],
				emptyBuckets: async () => blockers(attempts) ?? [],
				sleep: async (ms) => {
					sleeps.push(ms);
				},
				...extra,
			});
		} catch {
			failed = true;
		} finally {
			error.mock.restore();
		}
		return { attempts, sleeps, failed };
	}

	for (const length of [3, 5]) {
		it(`deletes a chain of ${length} buckets, one more per attempt`, async () => {
			const result = await destroy((attempt) => (attempt <= length ? [`bucket-${attempt}`] : undefined));
			assert.deepStrictEqual(result, { attempts: length + 1, sleeps: Array(length).fill(60_000), failed: false });
		});
	}

	it('stops after the ordinary retries on a bucket that fills again', async () => {
		const result = await destroy(() => ['refilled']);
		assert.deepStrictEqual(result, { attempts: 4, sleeps: [60_000, 60_000, 120_000], failed: true });
	});

	it('keeps the attempts and delays of a failure for which no bucket was emptied', async () => {
		const result = await destroy(() => []);
		assert.deepStrictEqual(result, { attempts: 3, sleeps: [60_000, 120_000], failed: true });
	});

	it('empties no bucket after the last attempt', async () => {
		let attempt = 0;
		const emptiedAfter: number[] = [];
		const result = await destroy(() => [], {
			beforeAttempt: async () => {
				attempt++;
			},
			emptyBuckets: async () => {
				emptiedAfter.push(attempt);
				return [];
			},
		});
		assert.strictEqual(result.attempts, 3);
		assert.deepStrictEqual(emptiedAfter, [1, 2]);
	});

	it('gives a bucket emptied after a throttled attempt no further extra retry', async () => {
		const result = await destroy(() => ['refilled'], {
			isThrottled: async (_stacks, _since, previousFailureAt) => previousFailureAt === undefined,
			random: () => 0.5,
		});
		assert.deepStrictEqual(result, { attempts: 4, sleeps: [45_000, 60_000, 120_000], failed: true });
	});

	it('stops a chain of buckets once the time for throttled retries is used up', async () => {
		let time = 0;
		const result = await destroy((attempt) => [`bucket-${attempt}`], {
			beforeAttempt: async () => {
				time += 5 * 60_000;
			},
			isThrottled: async (_stacks, _since, previousFailureAt) => previousFailureAt === undefined,
			sleep: async (ms) => {
				time += ms;
			},
			now: () => time,
			random: () => 0.5,
		});
		// The first failure is at 5 min, the fifth at 28.75 min: more than the 20 min budget later.
		assert.strictEqual(result.attempts, 5);
		assert.strictEqual(result.failed, true);
	});
});

// The list must be the set `cdk deploy --all` and `cdk destroy --all` select, by the
// name CloudFormation knows and in the stack's own Region. The production destroy and
// the bootstrap check of a deploy also read which stack depends on which, and the id
// the CDK CLI selects it by.
describe('topLevelStackNodes', () => {
	it('lists each top-level stack, not one inside a Stage, with its artifact id, CLI selector, environment and stack dependencies', (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'bb-stack-nodes-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(
			join(dir, 'manifest.json'),
			JSON.stringify({
				version: '36.0.0',
				artifacts: {
					'my-app.assets': { type: 'cdk:asset-manifest', properties: { file: 'my-app.assets.json' } },
					'my-app': {
						type: 'aws:cloudformation:stack',
						environment: 'aws://111122223333/eu-west-1',
						displayName: 'my-app',
						// Its asset manifest is a dependency too, but not a stack.
						dependencies: ['my-app.assets', 'edge-lambda-stack-x'],
						properties: { templateFile: 'my-app.template.json' },
					},
					'my-app-CfMonitoring-0a1b2c3d': {
						type: 'aws:cloudformation:stack',
						environment: 'aws://111122223333/us-east-1',
						displayName: 'my-app-CfMonitoring-0a1b2c3d',
						dependencies: ['my-app'],
						properties: { templateFile: 'monitoring.template.json' },
					},
					'edge-lambda-stack-x': {
						type: 'aws:cloudformation:stack',
						environment: 'aws://111122223333/us-east-1',
						properties: { templateFile: 'edge.template.json' },
					},
					MainStackABCD1234: {
						type: 'aws:cloudformation:stack',
						environment: 'aws://unknown-account/unknown-region',
						displayName: 'Parent/Main',
						properties: { templateFile: 'main.template.json', stackName: 'main-prod' },
					},
					'assembly-Stage': { type: 'cdk:cloud-assembly', properties: { directoryName: 'assembly-Stage' } },
				},
			}),
		);
		mkdirSync(join(dir, 'assembly-Stage'));
		writeFileSync(
			join(dir, 'assembly-Stage', 'manifest.json'),
			JSON.stringify({
				version: '36.0.0',
				artifacts: {
					'Stage-Staged': {
						type: 'aws:cloudformation:stack',
						environment: 'aws://111122223333/eu-west-1',
						displayName: 'Stage/Staged',
						properties: { templateFile: 'staged.template.json' },
					},
				},
			}),
		);
		assert.deepStrictEqual(topLevelStackNodes(dir), [
			{
				id: 'my-app',
				selector: 'my-app',
				stackName: 'my-app',
				region: 'eu-west-1',
				account: '111122223333',
				dependencies: ['edge-lambda-stack-x'],
			},
			{
				id: 'my-app-CfMonitoring-0a1b2c3d',
				selector: 'my-app-CfMonitoring-0a1b2c3d',
				stackName: 'my-app-CfMonitoring-0a1b2c3d',
				region: 'us-east-1',
				account: '111122223333',
				dependencies: ['my-app'],
			},
			{
				id: 'edge-lambda-stack-x',
				selector: 'edge-lambda-stack-x',
				stackName: 'edge-lambda-stack-x',
				region: 'us-east-1',
				account: '111122223333',
				dependencies: [],
			},
			// The CLI selects a stack by its construct path, not by its artifact id or its stack name.
			{
				id: 'MainStackABCD1234',
				selector: 'Parent/Main',
				stackName: 'main-prod',
				region: undefined,
				account: undefined,
				dependencies: [],
			},
		]);
	});

	it('returns [] when there is no assembly', () => {
		assert.deepStrictEqual(topLevelStackNodes(join(tmpdir(), 'bb-no-such-assembly')), []);
	});
});

// A Lambda@Edge function can't be deleted until CloudFront removes its
// replicas, hours after the distribution is gone. When the edge stack failed on
// that, retrying within minutes can't help, so the loop says so and stops.
describe('runDestroyWithRetries with a Lambda@Edge stack', () => {
	const stacks = [
		{ stackName: 'my-app', region: 'eu-west-1' },
		{ stackName: 'edge-lambda-stack-c8abc', region: 'us-east-1' },
	];

	function captureErrors(t: { after: (fn: () => void) => void }): string[] {
		const errors: string[] = [];
		const orig = console.error;
		console.error = (...a: unknown[]) => {
			errors.push(a.join(' '));
		};
		t.after(() => {
			console.error = orig;
		});
		return errors;
	}

	it('stops and says to re-run later when the edge stack failed on its replicated function', async (t) => {
		const errors = captureErrors(t);
		let attempts = 0;
		let slept = false;
		let emptied = false;
		const checked: string[][] = [];
		await assert.rejects(
			runDestroyWithRetries({
				runDestroy: () => {
					attempts++;
					throw new Error('edge-lambda-stack-c8abc: destroy failed');
				},
				listStacks: () => stacks,
				emptyBuckets: async () => {
					emptied = true;
					return [];
				},
				edgeReplicaBlocked: async (given, attemptStartedAt) => {
					assert.ok(attemptStartedAt > 0 && attemptStartedAt <= Date.now());
					checked.push(given.map((st) => st.stackName));
					return ['edge-lambda-stack-c8abc'];
				},
				sleep: async () => {
					slept = true;
				},
				retryDelays: [1, 1],
			}),
			/edge-lambda-stack-c8abc: destroy failed/,
		);
		assert.strictEqual(attempts, 1);
		assert.strictEqual(slept, false);
		assert.strictEqual(emptied, false);
		assert.deepStrictEqual(checked, [['my-app', 'edge-lambda-stack-c8abc']]);
		const hint = errors.join('\n');
		assert.match(hint, /edge-lambda-stack-c8abc can't be deleted yet/);
		assert.match(hint, /few hours/);
		assert.match(hint, /Run `npm run sandbox:destroy` again later/);
	});

	it('names the given re-run command', async (t) => {
		const errors = captureErrors(t);
		await assert.rejects(
			runDestroyWithRetries({
				runDestroy: () => {
					throw new Error('failed');
				},
				listStacks: () => stacks,
				emptyBuckets: async () => [],
				edgeReplicaBlocked: async () => ['edge-lambda-stack-c8abc'],
				sleep: async () => {},
				rerunCommand: 'npm run destroy',
			}),
		);
		assert.match(errors.join('\n'), /Run `npm run destroy` again later/);
	});

	it('keeps retrying when no edge stack is blocked by replicas, or when the check fails', async (t) => {
		captureErrors(t);
		for (const edgeReplicaBlocked of [
			async (): Promise<string[]> => [],
			async (): Promise<string[]> => {
				throw new Error('throttled');
			},
		]) {
			let attempts = 0;
			await runDestroyWithRetries({
				runDestroy: () => {
					attempts++;
					if (attempts === 1) throw new Error('failed');
				},
				listStacks: () => stacks,
				emptyBuckets: async () => [],
				edgeReplicaBlocked,
				sleep: async () => {},
				retryDelays: [1],
			});
			assert.strictEqual(attempts, 2);
		}
	});
});

describe('edgeStacksBlockedByReplicas', () => {
	const REPLICATED =
		'Lambda was unable to delete arn:aws:lambda:us-east-1:000000000000:function:fn:1 because it is a replicated ' +
		'function. Please see our documentation for Deleting Lambda@Edge Functions and Replicas.';

	/** A fake CloudFormation client per Region; records `stack@region` per call. */
	function fakeCfn(byStack: Record<string, unknown[] | Error>, calls: string[]) {
		return (region: string | undefined) => {
			const send: Send = async (cmd) => {
				calls.push(`${cmd.input.StackName}@${region ?? 'default'}`);
				const pages = byStack[cmd.input.StackName];
				if (pages instanceof Error) throw pages;
				const index = cmd.input.NextToken === undefined ? 0 : Number(cmd.input.NextToken);
				return { StackResourceSummaries: pages[index], NextToken: index + 1 < pages.length ? String(index + 1) : undefined };
			};
			return { send } as unknown as CloudFormationClient;
		};
	}

	const since = Date.parse('2026-10-23T12:00:00Z');
	const failed = (reason: string, at: string) => ({
		ResourceType: 'AWS::Lambda::Function',
		ResourceStatus: 'DELETE_FAILED',
		ResourceStatusReason: reason,
		LastUpdatedTimestamp: new Date(at),
	});

	it('returns the edge stacks whose function delete failed as replicated, looked up in their own Region', async () => {
		const calls: string[] = [];
		const blocked = await edgeStacksBlockedByReplicas(
			[
				{ stackName: 'my-app', region: 'eu-west-1' },
				{ stackName: 'edge-lambda-stack-a', region: 'us-east-1' },
				{ stackName: 'edge-lambda-stack-b', region: 'us-east-1' },
				{ stackName: 'edge-lambda-stack-c', region: 'us-east-1' },
				{ stackName: 'edge-lambda-stack-d', region: 'us-east-1' },
			],
			since,
			fakeCfn(
				{
					// second page carries the replicated failure, from this attempt
					'edge-lambda-stack-a': [
						[{ ResourceType: 'AWS::IAM::Role', ResourceStatus: 'DELETE_COMPLETE' }],
						[failed(REPLICATED, '2026-10-23T12:03:00Z')],
					],
					// failed for another reason: the ordinary retries apply
					'edge-lambda-stack-b': [[failed('Rate exceeded', '2026-10-23T12:03:00Z')]],
					'edge-lambda-stack-c': new Error('Stack with id edge-lambda-stack-c does not exist'),
					// a replicated failure left over from an earlier run: not this attempt's
					'edge-lambda-stack-d': [[failed(REPLICATED, '2026-10-23T08:00:00Z')]],
				},
				calls,
			),
		);
		assert.deepStrictEqual(blocked, ['edge-lambda-stack-a']);
		// my-app is not an edge stack, so it is never looked up
		assert.deepStrictEqual(calls, [
			'edge-lambda-stack-a@us-east-1',
			'edge-lambda-stack-a@us-east-1',
			'edge-lambda-stack-b@us-east-1',
			'edge-lambda-stack-c@us-east-1',
			'edge-lambda-stack-d@us-east-1',
		]);
	});

	it('returns [] without a call when there is no edge stack', async () => {
		const calls: string[] = [];
		assert.deepStrictEqual(await edgeStacksBlockedByReplicas([{ stackName: 'my-app' }], since, fakeCfn({}, calls)), []);
		assert.deepStrictEqual(calls, []);
	});
});

describe('destroyRetryClients', () => {
	it("uses the Region CDK deploys to, and a stack's own Region when it has one", async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'bb-retry-clients-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		// cdk.json's region comes first in CDK's lookup, before AWS_REGION.
		writeFileSync(join(dir, 'cdk.json'), JSON.stringify({ app: 'x', region: 'eu-west-3' }));
		const clients = await destroyRetryClients(dir);
		const regionOf = (client: { config: { region: () => Promise<string> | string } }) =>
			Promise.resolve(client.config.region());
		assert.strictEqual(await regionOf(clients.cfnFor(undefined)), 'eu-west-3');
		assert.strictEqual(await regionOf(clients.cfnFor('us-east-1')), 'us-east-1');
		assert.strictEqual(clients.cfnFor('us-east-1'), clients.cfnFor('us-east-1')); // one client per Region
		assert.strictEqual(await regionOf(clients.s3), 'eu-west-3');
	});

	it('uses the access keys of the environment, as CDK does, when AWS_PROFILE is set too', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'bb-retry-clients-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, 'cdk.json'), JSON.stringify({ app: 'x', region: 'eu-west-3' }));
		// A default SDK client would use the profile, and so another account than the one CDK
		// destroys in: the retry would empty the buckets of a stack of the same name there.
		const env = {
			HOME: dir,
			AWS_PROFILE: 'other-account',
			AWS_ACCESS_KEY_ID: 'AKIAEXAMPLEKEYS',
			AWS_SECRET_ACCESS_KEY: 'fixture-secret',
		};
		const clients = await destroyRetryClients(dir, env);
		// Static credentials: resolving them sends no request and reads no profile.
		for (const client of [clients.cfnFor(undefined), clients.cfnFor('us-east-1'), clients.s3]) {
			const credentials = await client.config.credentials();
			assert.strictEqual(credentials.accessKeyId, 'AKIAEXAMPLEKEYS');
			assert.strictEqual(credentials.secretAccessKey, 'fixture-secret');
		}
		// cdk.json's profile comes before the keys, in CDK and here.
		writeFileSync(join(dir, 'cdk.json'), JSON.stringify({ app: 'x', region: 'eu-west-3', profile: 'from-cdk-json' }));
		const profiled = await destroyRetryClients(dir, env);
		const profileOf = (config: object): unknown => ('profile' in config ? config.profile : undefined);
		assert.strictEqual(profileOf(profiled.cfnFor('us-east-1').config), 'from-cdk-json');
		assert.strictEqual(profileOf(profiled.s3.config), 'from-cdk-json');
	});
});
