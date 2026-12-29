// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * OS-level isolation for the local mock, through the optional peer dependency
 * `@anthropic-ai/sandbox-runtime` (bubblewrap on Linux, Seatbelt on macOS).
 *
 * When the package is installed and its dependencies are present, each mock
 * command runs with:
 * - reads denied in the user's home directory, except the session's own
 *   directories and the `PATH` entries under home (so tools installed there,
 *   such as a Node version manager, still run);
 * - writes allowed only in the session's directories;
 * - no network for `network: 'none'`; for `network: 'public'`, only the
 *   package registries and git hosts in {@link PUBLIC_HOSTS}, since the
 *   runtime does not allow an "any host" rule.
 *
 * When it can't be used, the mock runs commands unsandboxed and says why.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, relative, sep } from 'node:path';
import type { CodeSandboxNetwork } from './types.js';

/** Hosts a `network: 'public'` command may reach in local dev. */
export const PUBLIC_HOSTS = [
	'registry.npmjs.org',
	'registry.yarnpkg.com',
	'pypi.org',
	'files.pythonhosted.org',
	'github.com',
	'*.github.com',
	'*.githubusercontent.com',
	'proxy.golang.org',
	'sum.golang.org',
	'crates.io',
	'*.crates.io',
	'repo.maven.apache.org',
	'repo1.maven.org',
];

/** The directories of one session the command may use. */
export interface LocalSessionPaths {
	/** The session's home, also its working directory root. */
	home: string;
	/** The session's temp directory, given to the command as `TMPDIR`. */
	tmp: string;
}

export interface WrappedCommand {
	/** The shell command to run with `/bin/sh -c`. */
	command: string;
	/** Call once the command has exited, or failed to start. */
	release(): void;
}

export type LocalSandbox =
	| {
			sandboxed: true;
			wrap(command: string, paths: LocalSessionPaths, network: CodeSandboxNetwork): Promise<WrappedCommand>;
	  }
	| { sandboxed: false; reason: string };

// The runtime's manager is one per process, so the setup is too.
let setup: Promise<LocalSandbox> | undefined;

/** Set up the sandbox runtime once per process; never throws. */
export function getLocalSandbox(): Promise<LocalSandbox> {
	setup ??= createLocalSandbox();
	return setup;
}

/**
 * The directories of `PATH` tools inside `home`, which a read deny on `home`
 * would hide. Tools are often symlinks into their install root (`node/22/bin/npm`
 * points at `node/22/lib/...`), so for a `bin` entry at least two levels below
 * home the directory above it is included too. A shallower one, like
 * `~/.local/bin`, keeps only `bin`, so that `~/.local` as a whole stays hidden.
 */
export function toolDirsUnder(home: string, path: string = process.env.PATH ?? ''): string[] {
	const realHome = realOrNull(home) ?? home;
	const dirs = new Set<string>();
	for (const entry of path.split(delimiter)) {
		if (!isAbsolute(entry)) continue;
		const real = realOrNull(entry);
		if (real === null) continue;
		const rel = relative(realHome, real);
		if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
		dirs.add(real);
		const depth = rel.split(sep).length;
		if (basename(real) === 'bin' && depth >= 3) dirs.add(dirname(real));
	}
	return [...dirs];
}

function realOrNull(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

/** Run `true` in the sandbox; return the error output, or undefined when it ran. */
async function probe(
	manager: typeof import('@anthropic-ai/sandbox-runtime')['SandboxManager'],
): Promise<string | undefined> {
	let wrapped: string;
	try {
		wrapped = await manager.wrapWithSandbox('true');
	} catch (err) {
		return (err as Error).message;
	}
	return new Promise((resolve) => {
		execFile('/bin/sh', ['-c', wrapped], { timeout: 30_000 }, (err, _stdout, stderr) => {
			manager.cleanupAfterCommand();
			resolve(err ? stderr.trim().split('\n').at(-1) || err.message : undefined);
		});
	});
}

async function createLocalSandbox(): Promise<LocalSandbox> {
	let runtime: typeof import('@anthropic-ai/sandbox-runtime');
	try {
		runtime = await import('@anthropic-ai/sandbox-runtime');
	} catch {
		return { sandboxed: false, reason: 'install @anthropic-ai/sandbox-runtime to isolate local commands' };
	}
	const { SandboxManager } = runtime;
	if (!SandboxManager.isSupportedPlatform()) {
		return { sandboxed: false, reason: `@anthropic-ai/sandbox-runtime doesn't support ${process.platform}` };
	}
	const deps = SandboxManager.checkDependencies();
	if (deps.errors.length > 0) {
		return { sandboxed: false, reason: `@anthropic-ai/sandbox-runtime can't run: ${deps.errors.join('; ')}` };
	}
	try {
		// The process-wide policy: no network, no writes. Each command widens it
		// to its own session in wrap().
		await SandboxManager.initialize({
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem: { denyRead: [homedir()], allowWrite: [], denyWrite: [] },
		});
	} catch (err) {
		return { sandboxed: false, reason: `@anthropic-ai/sandbox-runtime failed to start: ${(err as Error).message}` };
	}
	// The dependency check finds the binaries, not whether this machine lets
	// them build a sandbox (inside Docker or another sandbox it often can't).
	// Run one empty command to find out, and fall back with its error if not.
	const probeError = await probe(SandboxManager);
	if (probeError !== undefined) {
		await SandboxManager.reset().catch(() => {});
		return { sandboxed: false, reason: `@anthropic-ai/sandbox-runtime can't create a sandbox here: ${probeError}` };
	}

	const home = homedir();
	const toolDirs = toolDirsUnder(home);
	return {
		sandboxed: true,
		async wrap(command, paths, network) {
			// An unguessable id ties the command's proxy connections to its own
			// allow list; the runtime asks for at least 128 bits of randomness.
			const commandId = randomBytes(16).toString('hex');
			if (network === 'public') {
				SandboxManager.registerCommandNetworkLists(commandId, { allowedDomains: PUBLIC_HOSTS });
			}
			const release = () => {
				SandboxManager.unregisterCommandNetworkLists(commandId);
				SandboxManager.cleanupAfterCommand();
			};
			try {
				const wrapped = await SandboxManager.wrapWithSandbox(
					command,
					undefined,
					{
						filesystem: {
							denyRead: [home],
							allowRead: [paths.home, paths.tmp, ...toolDirs],
							allowWrite: [paths.home, paths.tmp],
							denyWrite: [],
						},
					},
					undefined,
					{ commandId },
				);
				return { command: wrapped, release };
			} catch (err) {
				release();
				throw err;
			}
		},
	};
}
