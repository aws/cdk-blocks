// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The site source `npm run deploy` uploads to Amplify: the site directory as
 * a zip, without build output, dependencies, local state and credentials
 * (see `amplify/site-spec.ts`), and without what `.amplifyignore` lists, as
 * `aws amplifygen3 deploy` leaves out. The zip is deterministic (sorted
 * entries, fixed timestamps), so an unchanged source has the same digest and
 * the site isn't rebuilt.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { IgnoreStrategy } from 'aws-cdk-lib';
import { DEFAULT_SOURCE_EXCLUDES, SECRET_SOURCE_EXCLUDES } from '../amplify/site-spec.js';

/** The exclude patterns, in the order they apply (a later `!pattern` re-includes, except secrets). */
export function sourceExcludes(root: string, exclude: readonly string[]): string[] {
	const amplifyIgnore = join(root, '.amplifyignore');
	const ignored = existsSync(amplifyIgnore)
		? readFileSync(amplifyIgnore, 'utf-8')
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter((l) => l && !l.startsWith('#'))
		: [];
	const excludes = (list: readonly string[]) => list.filter((x) => !x.startsWith('!'));
	return [
		...DEFAULT_SOURCE_EXCLUDES,
		...exclude,
		...ignored,
		...SECRET_SOURCE_EXCLUDES,
		// App code in a directory named `credentials` ships (only a `credentials` file is a secret).
		'!credentials/',
		// The project's own excludes apply after that again, so `.amplifyignore` or `exclude` can still drop it.
		...excludes(ignored),
		...excludes(exclude),
	];
}

export interface SourceFile {
	/** The path in the zip, with `/` separators. */
	readonly name: string;
	readonly data: Buffer;
	/** Whether any execute bit is set: a checked-in script the build runs keeps working. */
	readonly executable?: boolean;
}

/**
 * The files of the site source, sorted by path. A symbolic link is followed
 * only when it stays inside the site directory and what it points to isn't
 * excluded either, so a link can't upload an excluded file (`.env`, a key)
 * under another name. A link back to a directory already walked is skipped.
 * `extraExcludes` are paths relative to the root (the CDK output directory).
 */
export function collectSource(
	root: string,
	exclude: readonly string[],
	warn: (line: string) => void = () => {},
	extraExcludes: readonly string[] = [],
): SourceFile[] {
	const strategy = IgnoreStrategy.git(root, [...sourceExcludes(root, exclude), ...extraExcludes.map((x) => `/${x}`)]);
	const realRoot = realpathSync(root);
	const ignored = (path: string, dir: boolean) => (dir ? strategy.ignores(path) && strategy.ignores(join(path, 'x')) : strategy.ignores(path));
	const out: SourceFile[] = [];
	const walking = new Set<string>([realRoot]);
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir).sort()) {
			const path = join(dir, entry);
			const name = relative(root, path).split(sep).join('/');
			let stat = lstatSync(path);
			let real = path;
			if (stat.isSymbolicLink()) {
				try {
					real = realpathSync(path);
					stat = statSync(path);
				} catch {
					warn(`Skipped ${name}: a broken symbolic link.`);
					continue;
				}
				if (real !== realRoot && !real.startsWith(realRoot + sep)) {
					warn(`Skipped ${name}: a symbolic link to ${real}, outside the site directory.`);
					continue;
				}
				// The excludes apply to what the link points to as well as to the link.
				if (real !== realRoot && ignored(join(root, relative(realRoot, real)), stat.isDirectory())) {
					warn(`Skipped ${name}: a symbolic link to ${relative(realRoot, real).split(sep).join('/')}, which is excluded.`);
					continue;
				}
			}
			// A directory is skipped only when what is inside it is ignored too: the
			// strategy sees no trailing slash, so a `!dir/` re-include applies only inside.
			if (stat.isDirectory()) {
				if (ignored(path, true)) continue;
				const realDir = realpathSync(path);
				if (walking.has(realDir)) {
					warn(`Skipped ${name}: a symbolic link to a directory that contains it.`);
					continue;
				}
				walking.add(realDir);
				walk(path);
				walking.delete(realDir);
			} else if (stat.isFile() && !ignored(path, false)) {
				out.push({ name, data: readFileSync(path), executable: (stat.mode & 0o111) !== 0 });
			}
		}
	};
	walk(root);
	return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(data: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** DOS date and time of 1980-01-01 00:00, the earliest a zip can hold: every entry gets it, so the zip is deterministic. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

/** A zip of the files (deflated, UTF-8 names). Not zip64: a site source over 4 GB is refused. */
export function zip(files: readonly SourceFile[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const f of files) {
		const name = Buffer.from(f.name, 'utf-8');
		const deflated = deflateRawSync(f.data);
		const stored = deflated.length >= f.data.length;
		const body = stored ? f.data : deflated;
		const crc = crc32(f.data);
		if (offset > 0xffffffff || body.length > 0xffffffff) throw new Error('The site source is over 4 GB, too large to upload.');
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6); // UTF-8 names
		local.writeUInt16LE(stored ? 0 : 8, 8);
		local.writeUInt16LE(DOS_TIME, 10);
		local.writeUInt16LE(DOS_DATE, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(f.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, name, body);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(0x031e, 4); // made by: Unix, zip 3.0
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(stored ? 0 : 8, 10);
		central.writeUInt16LE(DOS_TIME, 12);
		central.writeUInt16LE(DOS_DATE, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(f.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		// A regular file, rw-r--r--, or rwxr-xr-x when it is executable.
		central.writeUInt32LE(((f.executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += local.length + name.length + body.length;
	}
	const centralSize = centrals.reduce((n, b) => n + b.length, 0);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(centralSize, 12);
	end.writeUInt32LE(offset, 16);
	if (files.length > 0xffff) throw new Error('The site source has over 65535 files, too many to upload.');
	return Buffer.concat([...locals, ...centrals, end]);
}

/** The zip's SHA-256, base64, as Amplify's upload expects it. */
export function digestOf(body: Buffer): string {
	return createHash('sha256').update(body).digest('base64');
}
