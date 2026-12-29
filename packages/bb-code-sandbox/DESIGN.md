# CodeSandbox design

## Purpose

Agents and apps need to run code nobody reviewed: commands an agent writes, a
repository's build and tests, an uploaded script. That code must not run in the
app's own Lambda or container, where it could read the app's IAM credentials,
secrets and environment. `CodeSandbox` runs it in Amazon Bedrock AgentCore Code
Interpreter: a separate, isolated machine per session.

## Layers

| Entry | What it does |
| --- | --- |
| `index.cdk.ts` | One `CodeInterpreterCustom` per `CodeSandbox`. Network mode `SANDBOX` for `network: 'none'`, `PUBLIC` for `'public'`. Grants the shared execution role `StartCodeInterpreterSession`, `InvokeCodeInterpreter`, `StopCodeInterpreterSession` and `GetCodeInterpreterSession` on this interpreter only. Registers the interpreter id as `BLOCKS_CODE_SANDBOX_ID_<FULLID>`. |
| `index.aws.ts` | Starts, attaches to and stops sessions, and calls the interpreter's tools (`startCommandExecution`, `getTask`, `stopTask`, `writeFiles`, `readFiles`). |
| `index.mock.ts` | Runs each command as a `/bin/sh` child process in a session directory under `.cdk-blocks/local/data/<fullId>/sessions/<id>/home`, sandboxed by `local-sandbox.ts` when it can. |
| `local-sandbox.ts` | Wraps each mock command with the optional `@anthropic-ai/sandbox-runtime`, or reports why it can't. |
| `index.browser.ts` | Throws `NotSupported`: sessions need the app's AWS permissions. |
| `validation.ts` | Every input check, the shell line `exec()` runs, output normalization, and the config key. Both runtimes call it, so they accept and reject the same input. |

## Decisions

**Code Interpreter, not Fargate or Lambda.** A live test in December 2026
fetched the cdk-blocks repository into one session, ran `npm ci` (95 s), built
the whole monorepo (116 s) and ran the bb-kv-store and bb-agent tests. The
session started in about a second, needs no VPC and has its own execution role.
Its limits are a fixed image without git or Docker, a non-root user, 2 vCPUs,
8 GB of memory, about 9 GB of disk and 8 hours per session. Workloads beyond
those need a container backend, which a later option could add.

**No permissions inside the sandbox.** The interpreter's execution role is the
one `CodeInterpreterCustom` creates: only AgentCore can assume it, and the block
attaches no policy. Code in a session therefore has no useful AWS identity.

**No network by default.** `network: 'none'` maps to Code Interpreter's
`SANDBOX` mode, which blocked all outbound traffic in the live probe. Package
installs need `'public'`, which allows any outbound traffic; there is no
allowlist in this version.

**Commands run as background tasks.** `exec()` uses `startCommandExecution` and
polls `getTask` (200 ms, growing to 2 s), instead of `executeCommand`. No
request stays open during a long build, and a command past `timeoutSeconds` is
stopped with `stopTask`. `getTask` returns output only once the task ends, so
`exec()` can't stream.

**One combined output.** Code Interpreter's terminal merges standard output and
error, and returns it in `stdout` when the command succeeds and in `stderr` when
it fails. The block runs every command with `2>&1` and returns one `output`
string in both runtimes, with `\r\n` turned into `\n` and capped at the last
1 MiB.

**Empty stdin.** Nothing can type into a command, so `exec()` runs it with
stdin from `/dev/null`. A command that asks a question, such as `npx` offering
to install a package, reads end of input and fails at once instead of waiting
until `timeoutSeconds`. The live probe returned 3 MB of output without error; the cap keeps
results small enough for an agent's context.

**`cwd` and `env` don't leak.** `exec()` wraps the command in a subshell that
changes directory and exports the variables first, so later commands in the
same session start in the home directory with no extra variables.

**Paths stay in the home directory.** Code Interpreter rejects an absolute path
or `..` in `writeFiles` and `readFiles` as "path traversal". Both runtimes
reject the same paths up front with `ValidationFailed`, and apply the same rule
to `cwd`.

**Session errors.** An unknown session id returns 404 `ResourceNotFoundException`,
a stopped or expired one 400 `ValidationException` ("is not active"), and a call
on a session that was just stopped can return 409 `ConflictException` ("already
terminated"). All three become `SessionNotFound`. `close()` ignores them, so it is
idempotent.
`attach()` returns `null` for an unknown session, a session whose status isn't
`READY`, or one past its timeout.

**Stable error messages.** Tool and OS error text stays on a non-enumerable
`cause`; the branded error that crosses the RPC wire has a fixed message.

**Optional local sandbox.** The mock uses `@anthropic-ai/sandbox-runtime` when
it is installed, an optional peer dependency, because it is the one npm
package that sandboxes a single process on both Linux (bubblewrap with no
network namespace, plus a seccomp filter) and macOS (Seatbelt), with network
rules enforced by proxies in the dev server's process. Docker would match the
deployed image more closely but needs a daemon and makes every command slower;
Strands Box is a CLI with no npm package. The runtime needs system tools on
Linux, and kernels or containers often refuse the namespaces bubblewrap needs,
so the mock decides once per process: the package loads, the platform is
supported, `checkDependencies()` reports no errors, `initialize()` succeeds,
and a probe command (`true`) exits 0. If any step fails, it runs commands
unsandboxed and its warning names the step. It never falls back for a single
command: once sandboxed, a failed wrap is an `OperationFailed`. `isolation()`
exposes this decision, so a caller can refuse work it can't isolate; on AWS it
is always isolated, and at synth it throws like the other runtime methods.

The per-process policy denies network and writes. Each command widens it to its
session: reads of the home directory are denied except the session's
directories and the tool folders on `PATH` (with the install folder above a
`bin` at least two levels deep, since tools like `npm` are symlinks into it),
and writes are allowed in the session only. The runtime refuses an "any host"
rule, so `network: 'public'` registers a fixed list of package registries and
git hosts for the command, keyed by a random 128-bit command id.

## Mock and AWS differences

| Area | Mock | AWS |
| --- | --- | --- |
| Isolation | A process on the developer's machine; OS-sandboxed with `@anthropic-ai/sandbox-runtime`, none without it | A separate machine per session |
| Network | With the sandbox runtime: none, or an allowlist of package registries and git hosts for `'public'`. Without it: not limited | `SANDBOX` (none) or `PUBLIC` |
| Software | The developer's `PATH` | Amazon Linux 2023 image, no git or Docker |
| Session timeout | Checked when a call starts | Enforced by the service; a running command ends with the session |
| Environment | `PATH`, `HOME`, `TMPDIR`, `LANG` only | The image's environment, no AWS credentials |

## Agent tools

`asAgentTools()` returns plain tool definitions shaped like the Agent block's
`ToolDefinition`, the same way `KnowledgeBase.asAgentTool()` does, so this package
doesn't depend on `bb-agent`. The decisions:

- **The session comes from the tool context.** A `session` callback maps the
  per-call context to a session id or session; the model never names a session.
  The callback runs on every call, so a long-running agent picks up a session
  another process opened, and a retried run attempt can reuse it.
- **Four tools.** `runCommand`, `readFile`, `writeFile` and `editFile`. Listing and
  searching files is a command (`ls`, `grep`), so there is no tool for it. `editFile`
  replaces one exact occurrence, because rewriting a whole file to change a line
  costs tokens and loses unrelated lines when the model copies them wrong.
- **No approval.** Everything the tools do stays inside the session, which has no
  credentials and is discarded at its timeout. Side effects outside the sandbox
  (pushing, opening a pull request) belong in the app's own tools.
- **Untrusted output.** Command output and file contents come from code the app
  doesn't control, so every result is marked `untrustedOutput`.
- **Output caps for the model.** `exec()` keeps 1 MiB, which is too much for a
  model's context. The tools return at most `maxOutputChars` (20,000 by default):
  the end of command output, where builds report errors, and the start of a file.
- **Working directory.** `workingDirectory` roots every path and `cwd` the model
  passes, so prompts can say "the repository" instead of a path in the session.

## Not in this version

- Persistent storage across sessions (Code Interpreter has a file system
  configuration this block doesn't expose).
- A network allowlist, and a container backend for Docker or custom images.
- Streaming output while a command runs.
