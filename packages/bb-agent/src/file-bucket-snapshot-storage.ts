// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import type { SnapshotStorage, SnapshotLocation, Snapshot, SnapshotManifest } from '@strands-agents/sdk';
import type { FileBucket } from '@aws-cdk-blocks/bb-file-bucket';

/**
 * SnapshotStorage backed by FileBucket BB.
 * Used locally — on AWS, Strands' native S3Storage talks to the same bucket directly.
 *
 * Mirrors the Strands S3Storage implementation exactly so that local and AWS
 * produce identical key layouts. If S3Storage changes, update this to match.
 *
 * Key layout (same as S3Storage):
 *   <sessionId>/scopes/<scope>/<scopeId>/snapshots/snapshot_latest.json
 *   <sessionId>/scopes/<scope>/<scopeId>/snapshots/immutable_history/snapshot_<uuid>.json
 *   <sessionId>/scopes/<scope>/<scopeId>/snapshots/manifest.json
 *
 *   @see https://strandsagents.com/docs/user-guide/concepts/agents/session-management/#s3sessionmanager--s3storage
 *   @see https://strandsagents.com/docs/user-guide/concepts/agents/session-management
 */
export class FileBucketSnapshotStorage implements SnapshotStorage {
	constructor(private bucket: FileBucket) {}

	/** Base path for a scope's snapshots folder. */
	private basePath(location: SnapshotLocation): string {
		return `${location.sessionId}/scopes/${location.scope}/${location.scopeId}/snapshots`;
	}

	async saveSnapshot(params: { location: SnapshotLocation; snapshotId: string; isLatest: boolean; snapshot: Snapshot }): Promise<void> {
		const data = JSON.stringify(params.snapshot, null, 2);
		if (params.isLatest) {
			// Overwrite the mutable latest snapshot
			await this.bucket.put(`${this.basePath(params.location)}/snapshot_latest.json`, data);
		} else {
			// Append-only immutable checkpoint
			await this.bucket.put(`${this.basePath(params.location)}/immutable_history/snapshot_${params.snapshotId}.json`, data);
		}
	}

	async loadSnapshot(params: { location: SnapshotLocation; snapshotId?: string }): Promise<Snapshot | null> {
		const path = params.snapshotId
			? `${this.basePath(params.location)}/immutable_history/snapshot_${params.snapshotId}.json`
			: `${this.basePath(params.location)}/snapshot_latest.json`;
		const file = await this.bucket.get(path);
		if (!file) return null;
		return JSON.parse(file.body.toString());
	}

	async listSnapshotIds(params: { location: SnapshotLocation; limit?: number; startAfter?: string }): Promise<string[]> {
		const prefix = `${this.basePath(params.location)}/immutable_history/`;
		const ids: string[] = [];
		let pastCursor = !params.startAfter;
		for await (const file of this.bucket.scan({ prefix })) {
			const match = file.path.match(/snapshot_([\w-]+)\.json$/);
			if (!match) continue;
			const id = match[1];
			if (!pastCursor) {
				if (id === params.startAfter) pastCursor = true;
				continue;
			}
			ids.push(id);
			if (params.limit && ids.length >= params.limit) break;
		}
		return ids;
	}

	/** Permanently delete the session, every stored version included (see {@link deleteSessionVersions}). */
	async deleteSession(params: { sessionId: string }): Promise<void> {
		await deleteSessionVersions(this.bucket, params.sessionId);
	}

	async loadManifest(params: { location: SnapshotLocation }): Promise<SnapshotManifest> {
		const file = await this.bucket.get(`${this.basePath(params.location)}/manifest.json`);
		if (!file) return { schemaVersion: '1.0', updatedAt: new Date().toISOString() };
		return JSON.parse(file.body.toString());
	}

	async saveManifest(params: { location: SnapshotLocation; manifest: SnapshotManifest }): Promise<void> {
		await this.bucket.put(`${this.basePath(params.location)}/manifest.json`, JSON.stringify(params.manifest, null, 2));
	}
}

/** How many objects {@link deleteSessionVersions} works on at once. */
const DELETE_CONCURRENCY = 8;

/**
 * Permanently delete a session's snapshots: every version of every object under `<sessionId>/`.
 *
 * The session bucket is versioned (a FileBucket default), so a plain delete only adds a delete
 * marker and keeps the snapshot, which holds the conversation's model history, as a noncurrent
 * version until the bucket's noncurrent-version expiration removes it. Deleting each version by
 * its id removes the data at once and leaves no delete marker behind.
 *
 * Goes through the FileBucket's own API (`scan`, `listVersions`, `delete({ versionId })`), so the
 * local mock and S3 behave the same and the role needs no grant beyond the FileBucket's own
 * read/write grant (which covers `s3:ListBucketVersions` and `s3:DeleteObjectVersion`). Oldest
 * version first, so the current version goes last: an interrupted delete leaves the
 * conversation's latest state readable rather than a partly rolled-back one.
 *
 * Only objects that still have a current version are found (`scan` lists current objects): a key
 * that was already deleted with a delete marker keeps its older versions until they expire.
 * Nothing in the session layout deletes single keys, so a session has no such keys.
 */
export async function deleteSessionVersions(bucket: FileBucket, sessionId: string): Promise<void> {
	const paths: string[] = [];
	for await (const file of bucket.scan({ prefix: `${sessionId}/` })) paths.push(file.path);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < paths.length) {
			const path = paths[next++];
			const versions = await bucket.listVersions(path);
			// listVersions is newest first.
			for (const { versionId } of versions.reverse()) await bucket.delete(path, { versionId });
		}
	};
	await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, paths.length) }, worker));
}
