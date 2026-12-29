# CodeSandbox

Run untrusted code, builds and tests in isolated, short-lived sandboxes backed by Amazon Bedrock AgentCore Code Interpreter.

**AWS services:** Amazon Bedrock AgentCore Code Interpreter.

**When to use:** You need to run code you didn't write or review: commands an agent decides to run, building and testing a repository an agent changed, a script a user uploaded, analysis of an uploaded file.

**When NOT to use:** For your own trusted background work, use [`AsyncJob`](../bb-async-job/README.md) or a container [`Compute`](../bb-compute/README.md). A session is not a server: it ends at its timeout (at most 8 hours). It has no Docker, no root and no system package manager, and about 9 GB of disk.

> Design & mock/AWS parity details: [DESIGN.md](./DESIGN.md)

## Quick start

```typescript
import { ApiNamespace, CodeSandbox, Scope } from 'aws-cdk-blocks';

const scope = new Scope('my-app');
const sandbox = new CodeSandbox(scope, 'sandbox');

export const api = new ApiNamespace(scope, 'api', () => ({
	async runSnippet(code: string) {
		return sandbox.withSession(async session => {
			await session.writeFiles([{ path: 'snippet.js', content: code }]);
			const { exitCode, output } = await session.exec('node snippet.js', { timeoutSeconds: 30 });
			return { exitCode, output };
		});
	},
}));
```

Every API method is public by default: gate `runSnippet` with `auth.requireAuth(context)` before you deploy it.

## How a session works

`open()` starts a **session**: an isolated machine with its own file system.

- **Software:** Amazon Linux 2023 on ARM64 with 2 vCPUs and 8 GB of memory. Node.js, npm, Python, pip, gcc, make, curl and unzip are installed. git and Docker are not.
- **User:** commands run as a non-root user without `sudo`, in the session's home directory. Install other tools into the home directory, for example a Node.js release tarball.
- **Files:** paths in `writeFiles()`, `readFile()` and `cwd` are relative to the home directory. A session keeps its files until it ends; nothing survives the session.
- **Lifetime:** a session ends at `close()` or at its timeout, whichever comes first.
- **Credentials:** the session has no AWS credentials and none of your app's environment variables or secrets.
- **Network:** `network: 'none'` (the default) gives a session no network at all. `network: 'public'` allows outbound internet access, which `npm install`, `pip install` or a download needs.

Never pass a secret into a session, as a file, an `env` value or part of a command: the code you run there can read everything in it. Keep credentials in your own code, for example by fetching a repository yourself and writing its files into the session, and by pushing a change from your own code after reading the result back.

## API

### `new CodeSandbox(scope, id, options?)`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `network` | `'none' \| 'public'` | `'none'` | Network access for every session. Changing it replaces the Code Interpreter on the next deploy. |
| `sessionTimeoutMinutes` | `number` | `15` | Session lifetime when `open()` doesn't set one. Whole minutes from 1 to 480. |

### `CodeSandbox` methods

| Method | Returns | Description |
| --- | --- | --- |
| `open({ timeoutMinutes? })` | `Promise<CodeSandboxSession>` | Start a session. |
| `attach(sessionId)` | `Promise<CodeSandboxSession \| null>` | Use a session another request or process opened. `null` when it ended. |
| `withSession(fn, { timeoutMinutes? })` | `Promise<T>` | Open a session, run `fn`, and close the session, also when `fn` throws. |
| `isolation()` | `Promise<SandboxIsolation>` | Whether commands run isolated from the machine: always `{ isolated: true }` on AWS; in local dev, `{ isolated: false, reason }` when the [local sandbox](#isolating-local-commands) can't be used. |
| `asAgentTools({ session, workingDirectory?, maxOutputChars?, maxCommandSeconds? })` | `CodeSandboxAgentTools` | Tools for the `Agent` block that work in one session. See [Agent tools](#agent-tools). |

### `CodeSandboxSession`

| Member | Returns | Description |
| --- | --- | --- |
| `id` | `string` | Pass it to `attach()`. |
| `expiresAt` | `string` | When the session ends at the latest (ISO 8601). |
| `exec(command, { cwd?, env?, timeoutSeconds? })` | `Promise<ExecResult>` | Run `command` with `/bin/sh -c`. `cwd` and `env` apply to this command only. `timeoutSeconds` defaults to 600. |
| `writeFiles([{ path, content }])` | `Promise<void>` | Write files, creating parent directories. `content` is a string (UTF-8) or a `Uint8Array`. |
| `readFile(path)` | `Promise<string \| null>` | Read a file as UTF-8. `null` when it doesn't exist. |
| `close()` | `Promise<void>` | End the session. Closing an ended session does nothing. |

`ExecResult` has:

- `exitCode`: the exit code, or `null` when the command was stopped at `timeoutSeconds`.
- `output`: standard output and standard error together, in the order they were written, with `\n` line endings. At most the last 1 MiB is kept.
- `outputTruncated`: `true` when only the end of the output was kept.
- `timedOut`: `true` when the command ran past `timeoutSeconds`.
- `durationMs`: how long the command took.

A command that exits non-zero resolves with its `exitCode`; it doesn't throw.

### Agent tools

`asAgentTools(options)` returns four tool definitions for the `Agent` block. Pass each one to the `tool()` factory in the agent's `tools` callback:

| Tool | Input | Result |
| --- | --- | --- |
| `runCommand` | `command`, `cwd?`, `timeoutSeconds?` | `{ exitCode, output, truncated, timedOut }`. A failing command is a result, not an error. |
| `readFile` | `path` | `{ content, truncated }`. `content` is `null` when the file doesn't exist. |
| `writeFile` | `path`, `content` | `{ path, length }`. Creates parent directories and overwrites. |
| `editFile` | `path`, `oldText`, `newText` | `{ path, length }`. Fails unless `oldText` occurs exactly once. |

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `session` | `(context) => string \| CodeSandboxSession \| Promise<…>` | required | The session for a call, from the agent's tool context. Return a session id or an open session. Called on every tool call. |
| `workingDirectory` | `string` | home directory | Directory the tools work in. Paths and `cwd` the model passes are relative to it. |
| `maxOutputChars` | `number` | `20000` | Most characters returned to the model: the end of command output, the start of a file. From 1,000 to 1,000,000. |
| `maxCommandSeconds` | `number` | `600` | Longest a command may run. The model can ask for less. |

The model never chooses the session: it comes from the tool context your code passes to `stream()`, `submit()` or `resume()`. Results are marked as untrusted output, because they come from code in the sandbox. The tools don't ask for approval, since nothing they do leaves the session. Keep side effects such as a git push or a pull request in your own tools.

## Errors

Match an error with `isBlocksError(e, CodeSandboxErrors.<Constant>)`.

| Constant | `error.name` | Thrown when |
| --- | --- | --- |
| `ValidationFailed` | `ValidationFailedException` | An argument is invalid: an empty command, a path that is absolute or contains `..`, an env name that isn't `[A-Za-z_][A-Za-z0-9_]*`, a timeout out of range. |
| `SessionNotFound` | `SessionNotFoundException` | The session doesn't exist, was closed, or passed its timeout. Open a new one. |
| `OperationFailed` | `SandboxOperationFailedException` | The sandbox couldn't complete an operation, for example a write. |
| `NotSupported` | `NotSupportedException` | `CodeSandbox` was constructed in the browser, or the deployed app has no Code Interpreter id. |

## Examples

### Build and test a repository

The sandbox has no git and no credentials, so your code fetches the source and writes it in. With `network: 'public'`, `npm ci` can download packages.

```typescript
import { CodeSandbox, Scope } from 'aws-cdk-blocks';

const scope = new Scope('my-app');
const sandbox = new CodeSandbox(scope, 'builds', { network: 'public', sessionTimeoutMinutes: 60 });

export async function testRepository(files: { path: string; content: string }[]) {
	return sandbox.withSession(async session => {
		await session.writeFiles(files.map(f => ({ path: `repo/${f.path}`, content: f.content })));
		const install = await session.exec('npm ci', { cwd: 'repo', timeoutSeconds: 900 });
		if (install.exitCode !== 0) return { passed: false, output: install.output };
		const tests = await session.exec('npm test', { cwd: 'repo', timeoutSeconds: 1800 });
		return { passed: tests.exitCode === 0, output: tests.output };
	});
}
```

### Give an agent a sandbox

The app opens the session and puts the code in it; the agent works in it through the tools. The session id travels in the tool context, so the model can't reach another task's session.

```typescript
import { Agent, CodeSandbox, Scope } from 'aws-cdk-blocks';
import { z } from 'zod';

const scope = new Scope('my-app');
const sandbox = new CodeSandbox(scope, 'workspaces', { network: 'public' });
const sandboxTools = sandbox.asAgentTools<{ sandboxSessionId: string }>({
	session: context => context.sandboxSessionId,
	workingDirectory: 'repo',
});

const coder = new Agent(scope, 'coder', {
	systemPrompt: 'You fix bugs in the repository. Run the tests to check your change.',
	toolContextSchema: z.object({ sandboxSessionId: z.string() }),
	tools: tool => ({
		runCommand: tool(sandboxTools.runCommand),
		readFile: tool(sandboxTools.readFile),
		writeFile: tool(sandboxTools.writeFile),
		editFile: tool(sandboxTools.editFile),
	}),
});

export async function fix(files: { path: string; content: string }[], task: string) {
	return sandbox.withSession(async session => {
		await session.writeFiles(files.map(f => ({ path: `repo/${f.path}`, content: f.content })));
		const turn = await coder.stream(task, { context: { sandboxSessionId: session.id } });
		const done = await turn.complete();
		// The sandbox has no git: read back the files your code needs, then commit them outside.
		const changed = await Promise.all(files.map(async f => ({ path: f.path, content: await session.readFile(`repo/${f.path}`) })));
		return { answer: done.text, files: changed };
	}, { timeoutMinutes: 60 });
}
```

### Keep a session across requests

```typescript
import { CodeSandbox, Scope } from 'aws-cdk-blocks';

const scope = new Scope('my-app');
const sandbox = new CodeSandbox(scope, 'workspace', { sessionTimeoutMinutes: 120 });

export async function startWorkspace(): Promise<string> {
	const session = await sandbox.open();
	return session.id;
}

export async function run(sessionId: string, command: string) {
	const session = await sandbox.attach(sessionId);
	if (!session) return { expired: true as const };
	return { expired: false as const, result: await session.exec(command) };
}
```

## Local Development

`npm run dev` runs the mock entry (`index.mock.ts`): no AWS account required.

The mock runs each command as a `/bin/sh` process on your machine, in a session directory under `.cdk-blocks/local/data/<fullId>/sessions/`. `rm -rf .cdk-blocks/local/data .bb-data` resets it, along with legacy data. Commands get only `PATH`, `HOME` (the session directory), `TMPDIR` (the session's temp directory) and `LANG`, not the dev server's other environment variables.

### Isolating local commands

Install the optional [`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime) package and the mock runs each command in an OS-level sandbox (bubblewrap on Linux, Seatbelt on macOS):

```bash
npm install --save-dev @anthropic-ai/sandbox-runtime
# Linux also needs: bubblewrap, socat and ripgrep (for example `sudo dnf install bubblewrap socat ripgrep`)
# macOS also needs: ripgrep (`brew install ripgrep`)
```

With it, a command:

- can't read your home directory, except its own session and the tool folders on your `PATH` (so a Node or Python version manager in your home directory still works);
- can write only in its session;
- has no network with `network: 'none'`. With `'public'` it reaches only common package registries and git hosts (npm, PyPI, GitHub, Go, crates.io, Maven Central), through a proxy that programs must honor through `HTTPS_PROXY`. Node's built-in `fetch` doesn't, so it gets no network.

The mock checks once per process that the package, its system tools and the OS let it create a sandbox. If any of them is missing, for example inside Docker or on Ubuntu 24.04 without the AppArmor change the package documents, it runs commands unsandboxed and its warning says why. `sandbox.isolation()` returns the same answer to code, so a caller such as the `Agent` block can refuse to run what it can't isolate.

### Differences from AWS

- **Isolation.** Without the sandbox runtime, commands run as your user with full access to your files, so run only code you trust. With it, they still run on your machine's kernel, not in a separate machine. The mock prints which mode it uses once per process.
- **Network.** Without the sandbox runtime, `network: 'none'` doesn't block network access locally. With it, `'public'` is an allowlist, not open internet.
- **Your machine's software.** Commands use the Node.js, Python and other tools on your `PATH`, so versions can differ from the deployed sandbox, and git or Docker may be present.
- **Ending.** A local session expires at its timeout like on AWS, but a command already running is not stopped then; only `timeoutSeconds` stops it.
