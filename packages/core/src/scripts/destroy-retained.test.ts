// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { S3Client } from '@aws-sdk/client-s3';

import { findStackId, productionDestroyDeps, retainedByDestroy, retainedResourcesNote } from './destroy.js';
import { log } from './log.js';
import { runDestroyWithRetries } from './sandbox.js';

type Command = { constructor: { name: string }; input: { StackName?: string; NextToken?: string } };

/** A CloudFormation client whose events come in `pages`, newest first, as DescribeStackEvents returns them. */
function fakeCfn(pages: Array<Array<Record<string, unknown>>>) {
	const calls: Array<{ name: string; input: Command['input'] }> = [];
	return {
		calls,
		async send(command: unknown) {
			const { constructor: type, input } = command as Command;
			calls.push({ name: type.name, input });
			if (type.name === 'DescribeStacksCommand')
				return { Stacks: [{ StackId: 'arn:aws:cloudformation:us-east-1:1:stack/app-prod/abc' }] };
			const index = Number(input.NextToken ?? 0);
			return {
				StackEvents: pages[index] ?? [],
				NextToken: index + 1 < pages.length ? String(index + 1) : undefined,
			};
		},
	};
}

const ev = (id: string, fields: Record<string, unknown>) => ({ EventId: id, ...fields });
const table = (id: string, name = 'app-prod-todos') =>
	ev(id, {
		ResourceType: 'AWS::DynamoDB::Table',
		LogicalResourceId: 'todos1A2B',
		PhysicalResourceId: name,
		ResourceStatus: 'DELETE_SKIPPED',
	});
const bucket = (id: string, name = 'app-prod-logs') =>
	ev(id, {
		ResourceType: 'AWS::S3::Bucket',
		LogicalResourceId: 'logs3C4D',
		PhysicalResourceId: name,
		ResourceStatus: 'DELETE_SKIPPED',
	});
const deleted = (id: string) =>
	ev(id, {
		ResourceType: 'AWS::Lambda::Function',
		LogicalResourceId: 'fn',
		PhysicalResourceId: 'app-prod-fn',
		ResourceStatus: 'DELETE_COMPLETE',
	});
const stackEvent = (id: string, status: string) =>
	ev(id, { ResourceType: 'AWS::CloudFormation::Stack', LogicalResourceId: 'app-prod', ResourceStatus: status });

describe('retained resources after a destroy', () => {
	it('reads the stack id before the delete and asks for events by that id', async () => {
		const cfn = fakeCfn([[table('t1'), ev('marker', {})]]);
		const stackId = await findStackId(cfn, 'app-prod');
		assert.strictEqual(stackId, 'arn:aws:cloudformation:us-east-1:1:stack/app-prod/abc');
		await retainedByDestroy(cfn, stackId as string, 'marker');
		assert.strictEqual(cfn.calls[1].input.StackName, stackId);
	});

	it('lists each DELETE_SKIPPED resource once, across pages, and nothing else', async () => {
		const cfn = fakeCfn([
			[stackEvent('s1', 'DELETE_COMPLETE'), deleted('d1'), table('t1')],
			[
				bucket('b1'),
				table('t2'),
				ev('marker', { ResourceType: 'AWS::CloudFormation::Stack', ResourceStatus: 'UPDATE_COMPLETE' }),
			],
		]);
		const found = await retainedByDestroy(cfn, 'arn', 'marker');
		assert.deepStrictEqual(
			found.map((r) => r.physicalId),
			['app-prod-todos', 'app-prod-logs'],
		);
	});

	// Repro for the review finding: DELETE_SKIPPED events from an earlier deploy or update
	// (older than the marker read before this destroy) must not be reported as kept by this destroy.
	it('ignores DELETE_SKIPPED events older than the event read before the destroy', async () => {
		const cfn = fakeCfn([
			[stackEvent('s1', 'DELETE_COMPLETE'), table('t-now')],
			[
				ev('marker', { ResourceType: 'AWS::CloudFormation::Stack', ResourceStatus: 'UPDATE_COMPLETE' }),
				bucket('b-old', 'old-user-deleted-bucket'),
				table('t-old', 'old-table'),
			],
		]);
		const found = await retainedByDestroy(cfn, 'arn', 'marker');
		assert.deepStrictEqual(
			found.map((r) => r.physicalId),
			['app-prod-todos'],
		);
	});

	it('throws when the event read before the destroy is not in the stack events', async () => {
		await assert.rejects(
			retainedByDestroy(fakeCfn([[stackEvent('s1', 'DELETE_COMPLETE'), table('t1')]]), 'arn', 'gone'),
			/not found/,
		);
	});

	it('says nothing when no resource was kept', async () => {
		const found = await retainedByDestroy(
			fakeCfn([[stackEvent('s1', 'DELETE_COMPLETE'), deleted('d1'), ev('marker', {})]]),
			'arn',
			'marker',
		);
		assert.strictEqual(retainedResourcesNote(found), undefined);
	});

	it('names each kept resource and how to remove a table and a bucket', () => {
		const note = retainedResourcesNote([
			{ type: 'AWS::DynamoDB::Table', logicalId: 'todos1A2B', physicalId: 'app-prod-todos' },
			{ type: 'AWS::S3::Bucket', logicalId: 'logs3C4D', physicalId: 'app-prod-logs' },
		]) as string;
		assert.match(note, /2 resources were kept/);
		assert.match(note, /AWS::DynamoDB::Table {2}app-prod-todos/);
		assert.match(note, /AWS::S3::Bucket {2}app-prod-logs/);
		assert.match(note, /--no-deletion-protection-enabled/);
		assert.match(note, /Empty bucket/);
		assert.match(note, /aws s3 rb/);
	});

	it('falls back to the logical id when the physical id is unknown', () => {
		assert.match(
			retainedResourcesNote([{ type: 'AWS::Foo::Bar', logicalId: 'Foo1' }]) as string,
			/AWS::Foo::Bar {2}Foo1/,
		);
	});
});

describe('runDestroyWithRetries afterDestroy', () => {
	it('skips absent stacks but warns when their ids cannot be read', async () => {
		const cfn = {
			async send(command: unknown) {
				const { input } = command as Command;
				if (input.StackName === 'absent') {
					throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
				}
				throw Object.assign(new Error('not authorized'), { name: 'AccessDenied' });
			},
		} as unknown as CloudFormationClient;
		const stacks = ['absent', 'denied'].map((name) => ({
			id: name, selector: name, stackName: name, region: 'us-east-1', account: '1', dependencies: [],
		}));
		const deps = productionDestroyDeps(
			{ cdkAppPath: 'cdk.ts', projectRoot: '/app' }, {},
			{ assemblyDir: '/app/out', stacks, account: '1' },
			{ cfnFor: () => cfn, s3: {} as S3Client },
		);
		const warnings: string[] = [];
		const warn = mock.method(log, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
		try {
			await deps.beforeAttempt?.();
			await deps.afterDestroy?.();
		} finally {
			warn.mock.restore();
		}
		assert.doesNotMatch(warnings.join('\n'), /absent/);
		assert.match(warnings.join('\n'), /denied/);
	});

	it('reports resources retained in an earlier attempt, including from a stack already deleted', async () => {
		let attempt = 0;
		const cfn = {
			async send(command: unknown) {
				const { constructor: type, input } = command as Command;
				const name = input.StackName as string;
				const stack = name.endsWith('/gone') ? 'gone' : name.endsWith('/app') ? 'app' : name;
				if (attempt > 0 && stack === 'gone' && name === 'gone') {
					throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
				}
				if (type.name === 'DescribeStacksCommand') return { Stacks: [{ StackId: `arn/${stack}` }] };
				const marker = ev(`${stack}-before`, {});
				const old = bucket('old', 'old-bucket');
				return { StackEvents: attempt === 0 ? [marker, old] : [
					stack === 'app' ? table('new', 'retained-table') : bucket('new', 'retained-bucket'), marker, old,
				] };
			},
		} as unknown as CloudFormationClient;
		const stacks = ['app', 'gone'].map((name) => ({
			id: name, selector: name, stackName: name, region: 'us-east-1', account: '1', dependencies: [],
		}));
		const deps = productionDestroyDeps(
			{ cdkAppPath: 'cdk.ts', projectRoot: '/app' }, {},
			{ assemblyDir: '/app/out', stacks, account: '1' },
			{ cfnFor: () => cfn, s3: {} as S3Client },
		);
		const output: string[] = [];
		const log = mock.method(console, 'log', (...args: unknown[]) => { output.push(args.join(' ')); });
		try {
			await runDestroyWithRetries({
				...deps,
				runDestroy: () => { if (++attempt === 1) throw new Error('retry'); },
				isThrottled: async () => false,
				emptyBuckets: async () => {},
				sleep: async () => {},
				retryDelays: [0],
			});
		} finally {
			log.mock.restore();
		}
		assert.match(output.join('\n'), /retained-table/);
		assert.match(output.join('\n'), /retained-bucket/);
		assert.doesNotMatch(output.join('\n'), /old-bucket/);
	});

	async function run(afterDestroy: () => Promise<void>, runDestroy: () => void = () => {}) {
		const logs: string[] = [];
		const orig = console.log;
		console.log = (...a: unknown[]) => {
			logs.push(a.join(' '));
		};
		let error: unknown;
		try {
			await runDestroyWithRetries({
				runDestroy,
				listStacks: () => [],
				emptyBuckets: async () => {},
				sleep: async () => {},
				retryDelays: [],
				afterDestroy,
			});
		} catch (e) {
			error = e;
		} finally {
			console.log = orig;
		}
		return { logs, error };
	}

	it('runs once after the success line', async () => {
		let calls = 0;
		const { logs } = await run(async () => {
			calls++;
			console.log('after');
		});
		assert.strictEqual(calls, 1);
		assert.ok(logs.findIndex((l) => l.includes('destroyed!')) < logs.indexOf('after'), logs.join('\n'));
	});

	it('does not fail a destroy that already succeeded when it throws', async () => {
		const { error } = await run(async () => {
			throw new Error('AccessDenied');
		});
		assert.strictEqual(error, undefined);
	});

	it('does not run when the destroy fails', async () => {
		let calls = 0;
		const { error } = await run(
			async () => {
				calls++;
			},
			() => {
				throw new Error('boom');
			},
		);
		assert.ok(error);
		assert.strictEqual(calls, 0);
	});
});
