# @aws-cdk-blocks/bb-realtime

## 1.0.1

### Patch Changes

- d59d548: Fix server-side `subscribe()` on AWS opening a WebSocket that is never closed when the returned unsubscribe runs before the server-side WebSocket is opened (for example, when unsubscribing synchronously).
- bdac75d: An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

  If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.

  The X-Ray change comes from `@aws-cdk-blocks/bb-tracer`. `aws-cdk-blocks` 1.x accepts newer versions of it, so an app that stays on an earlier `aws-cdk-blocks` also gets the change when its lockfile is refreshed.

- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- 5290e0a: The client response middleware of `Realtime` and `FileBucket` now keeps every own JSON key of an API response, including `__proto__`, as an ordinary data property, and every object it returns has `Object.prototype` as its prototype. Channel and file descriptors still hydrate into live client handles. Apps need no changes.
- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 48ee236: Correct published Realtime and Agent documentation to describe API Gateway WebSocket and DynamoDB rather than the previous AppSync or IoT architecture.
- b16f2d6: A deployed Realtime connection that sends a `publish` message now gets the same `error` frame the local server returns, instead of no reply. The README now states that ordering is guaranteed only between publishes awaited one after another.
- 4bc9645: Fix deployed Realtime subscriptions missing the first messages published right after `established` resolved. `publish()` finds subscribers through a DynamoDB global secondary index, which is updated shortly after the subscription is written, so a publish sent at once could find no subscriber and drop the message. The server now confirms a subscription once `publish()` can find it, or after at most about 3 seconds: if the index still doesn't show it, or the lookup fails (for example, read throttling), it confirms anyway and logs a warning, so `established` never waits longer than that. This also covers a connection that unsubscribes from a channel and subscribes to it again right away: the server waits for the new subscription, not the previous one the index may still show.
- 7b5a1d5: Documents that Realtime delivery is best-effort and how to build on it: save first, publish as a hint with an id and version, re-sync in `onReconnect`, and publish from an `AsyncJob` when a failed publish must be retried.
- 602ca2a: A Realtime client tries to reconnect within half a second after its WebSocket drops, where it used to wait 1 second, so it misses fewer messages. If that attempt fails it retries as before, with random waits added so clients that are cut off together do not reconnect together. When the server stays unreachable, the client now gives up after 6 attempts with waits of 31 to 48 seconds in total, where it used to give up after 5 attempts with waits of 31 seconds. While a server is down, a single client therefore comes back somewhat later than before: after 1 second of downtime it is connected again after about 1.9 seconds instead of 1.4, after 10 seconds after about 19 seconds instead of 16.

  The waits count only the time between attempts. Each attempt adds the time it takes to fail, and as before the client sets no time limit for a connection that stalls without failing.

  When two subscriptions on a channel use the same callback function, unsubscribing one no longer silences the other. The function is still called once per message, until every subscription that uses it has unsubscribed.

  The subscriptions of a channel share one stored token. A subscribe from a handle that the app kept no longer replaces it with an older one, and a reconnect of the deployed client uses the newest connect token that a subscribe brought.

- 90a36ef: The Realtime WebSocket handler now ignores a `GoneException` when it replies to a subscribe from a client that has already disconnected, instead of failing the invocation and logging the SDK error.
- cb1dc82: Server-side `Realtime` subscribers in the same process now each receive their own copy of a published message, in the JSON form a WebSocket delivers. Before, the local mock (and, on AWS, same-process delivery before a subscriber's socket was live) handed every handler the publisher's object, so a handler that mutated its message changed it for the next handler and for the publisher, and values such as a `Date` arrived unconverted.
- 4393287: With `defaults.accessLogging` on, the Realtime WebSocket stage now also has execution logging at `INFO`, next to its JSON access logs. Data trace stays off, so message bodies are not logged. It uses the account-level API Gateway CloudWatch Logs role the access logs already need, so no second `AWS::ApiGateway::Account` is created. The execution log group (`/aws/apigateway/{apiId}/rt`) gets the stack's log retention and removal policy, instead of being left with no expiry outside the stack. A small custom-resource Lambda (CDK's `LogRetention`) applies them and reuses the group if it already exists, so turning `accessLogging` off and on again deploys cleanly. With `accessLogging` off (the default in both presets) nothing changes.
- f9a6e94: Remove test assertions that duplicate what each test already checks about the current behavior. Tests only; no behavior change.
- Updated dependencies [62eb34e]
- Updated dependencies [ba17e13]
- Updated dependencies [1e88d52]
- Updated dependencies [42eaaa7]
- Updated dependencies [8f4d84d]
- Updated dependencies [bdac75d]
- Updated dependencies [848b6f4]
- Updated dependencies [d3d658b]
- Updated dependencies [8fc2801]
- Updated dependencies [cd1234e]
- Updated dependencies [e114168]
- Updated dependencies [0efb3e2]
- Updated dependencies [6c51a13]
- Updated dependencies [d54eef0]
- Updated dependencies [bc97b17]
- Updated dependencies [6f3355b]
- Updated dependencies [3b66b2a]
- Updated dependencies [00d30e5]
- Updated dependencies [00d30e5]
- Updated dependencies [4a657ed]
- Updated dependencies [2bba814]
- Updated dependencies [c9f3dda]
- Updated dependencies [ef305b8]
- Updated dependencies [2891978]
- Updated dependencies [e474b0d]
- Updated dependencies [3569ea8]
- Updated dependencies [67a2b28]
- Updated dependencies [dba8f95]
- Updated dependencies [e51858a]
- Updated dependencies [598864b]
- Updated dependencies [6e0827f]
- Updated dependencies [87dec66]
- Updated dependencies [e013282]
- Updated dependencies [bfadca1]
- Updated dependencies [ed9bda5]
- Updated dependencies [901710f]
- Updated dependencies [e9aaf13]
- Updated dependencies [98a8ec7]
- Updated dependencies [753ea44]
- Updated dependencies [67336fc]
- Updated dependencies [d0c8db5]
- Updated dependencies [dc0957f]
- Updated dependencies [af8ba8e]
- Updated dependencies [8cf0ec8]
- Updated dependencies [8d817ff]
- Updated dependencies [3859e47]
- Updated dependencies [d26646e]
- Updated dependencies [619f567]
- Updated dependencies [cd5cbb5]
- Updated dependencies [a35c102]
- Updated dependencies [adcc277]
- Updated dependencies [82bc015]
- Updated dependencies [3e49417]
- Updated dependencies [101b18c]
- Updated dependencies [cba02e7]
- Updated dependencies [4ebc833]
- Updated dependencies [1ed6e32]
- Updated dependencies [e9f4af0]
- Updated dependencies [2de6d30]
- Updated dependencies [572ac31]
- Updated dependencies [e18fc25]
- Updated dependencies [2fa0863]
- Updated dependencies [51cdc0f]
- Updated dependencies [89d006b]
- Updated dependencies [c6cd41c]
- Updated dependencies [8e2da51]
- Updated dependencies [ad0d6e9]
- Updated dependencies [8cf1255]
- Updated dependencies [30298fe]
- Updated dependencies [42e947d]
- Updated dependencies [598864b]
- Updated dependencies [f9a6e94]
- Updated dependencies [98c16a1]
- Updated dependencies [6512cdf]
- Updated dependencies [fe709b2]
- Updated dependencies [b1f57bc]
- Updated dependencies [f11f0a6]
- Updated dependencies [81190fd]
- Updated dependencies [8ebe82f]
- Updated dependencies [1cd3cc2]
- Updated dependencies [c9e97b8]
- Updated dependencies [9fcc002]
- Updated dependencies [ae00f24]
- Updated dependencies [590ae95]
- Updated dependencies [bff967a]
- Updated dependencies [9316f20]
- Updated dependencies [280d9c6]
- Updated dependencies [d56734c]
- Updated dependencies [dcbc505]
- Updated dependencies [4fa8ff6]
- Updated dependencies [604ba1b]
- Updated dependencies [4a999ab]
- Updated dependencies [bd16eaa]
- Updated dependencies [01259a7]
- Updated dependencies [1f7712c]
  - @aws-cdk-blocks/core@1.1.0
  - @aws-cdk-blocks/bb-kv-store@1.1.0
  - @aws-cdk-blocks/bb-lambda-compute@1.0.1
  - @aws-cdk-blocks/bb-logger@1.0.1
  - @aws-cdk-blocks/bb-secret@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.2 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/bb-realtime` 0.x

- The package is now `@aws-cdk-blocks/bb-realtime`. Install it in place of `@aws-blocks/bb-realtime`, and change the import specifiers.
- 42b84b2: Add `getChannel(namespace, channel, { scope: 'exact' })` and validate channel names.
- eb60b04: Bind channel handles to the signed-in user, re-check subscriptions on ping, and add `revokeAccess()`.
- d354055: The connection token key now follows `defaults.secretsStore`.

### Since 1.0.0-rc.2

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The README separates the AWS behavior from the local WebSocket server and lists `revokeAccess` among the runtime-only methods.

## 1.0.0-rc.1

### Patch Changes

- e529b00: The README error examples import the error constants and `isBlocksError` from `aws-cdk-blocks`, which works in backend and client code.
- fbe48c5: Local data moved from `.bb-data/{fullId}/` to `.cdk-blocks/local/data/{fullId}/`, and existing data is copied over on first use. The `@aws-cdk-blocks/core` changelog has the upgrade steps.

## 1.0.0-rc.0

### Major Changes

- e50b9e9: **Breaking: every published package moves from the `@aws-blocks` scope to `@aws-cdk-blocks`, and `@aws-blocks/blocks` becomes the unscoped `aws-cdk-blocks`.**

  To upgrade:

  1. In `package.json`, replace `@aws-blocks/blocks` with `aws-cdk-blocks` and every other `@aws-blocks/` name with `@aws-cdk-blocks/`, for example `@aws-cdk-blocks/core`.
  2. Make the same replacement in the specifier of every import.
  3. Change each `Annotations.of(stack).acknowledgeWarning('@aws-blocks/…')` call to the `@aws-cdk-blocks/` prefix, or `cdk synth --strict` fails on the warning.
  4. Keep the CDK context key `@aws-blocks/bb-data:encryptStorageByDefault` in `cdk.json` as it is, because renaming it makes CloudFormation replace the cluster.
  5. If you publish a block, move its dependency from `@aws-blocks/core` to `@aws-cdk-blocks/core`.

  No export or option moved, and the old `@aws-blocks/*` packages stop receiving releases.

### Minor Changes

- 42b84b2: Adds `getChannel(namespace, channel, { scope: 'exact' })`, whose token authorizes the channel only and none of its sub-channels. `publish()`, `subscribe()`, and `getChannel()` throw `RealtimeErrors.ValidationFailed` for a channel name that is empty or has an empty, `.`, or `..` segment.

- eb60b04: **Breaking: Realtime tokens now carry `iat` and `jti`, and handles issued before the upgrade stop working.**

  To upgrade:

  1. Pass the session's user id, `user.userSub`, as `principal` in `getChannel(namespace, channel, { principal })` for every channel that belongs to a user.
  2. To revoke a user's access, call the new `rt.revokeAccess(principal)`, and make your app's `refresh` endpoint refuse that user too.

  Clients that pass `refresh` recover on their next reconnect, and other clients must call your API method again. Subscriptions are re-checked on every keep-alive ping and at fan-out.

- d354055: **Breaking: with `BlocksPresets.production`, the connection token key moves to a new Secrets Manager secret with a new value, and the deploy deletes the old SSM parameter.** To keep the existing key, set `secretsStore: 'ssm'` in `defaults` before you deploy this version. Otherwise, on their next reconnect, clients that do not pass `refresh` to `subscribe()` receive `onDisconnect('error')` and must call `getChannel()` again. Sandbox stacks do not change.

### Patch Changes

- d01c34c: Adds exports for the types `AgentBase`, `ConversationManagerConfig`, `MessageMetadata`, `GuardrailsConfig`, and `InferenceConfig` in `@aws-cdk-blocks/bb-agent`, `InferMessage` in `@aws-cdk-blocks/bb-realtime`, and `ApiNamespaceConstructor` and `AsyncAPI` in `@aws-cdk-blocks/core`.
- b2eb306: A specific IPv6 `BLOCKS_DEV_HOST` (for example `fd00::1`) now admits the local realtime WebSocket from its bracketed origin (`http://[fd00::1]:3000`).
- bfaddeb: In local dev, a second subscriber to a channel that is already subscribed on the same connection gets its `established` promise resolved. Before, `await sub.established` on any later subscriber never settled.

- 703238f: **Breaking: the scaffolded backend folder is `cdk-blocks/`, not `aws-blocks/`.**

  To upgrade:

  1. Rename the `aws-blocks/` directory to `cdk-blocks/`.
  2. Change the `"workspaces"` entry that names it.
  3. Change the `"name"` in its `cdk-blocks/package.json` to `cdk-blocks`.
  4. Change every `from 'aws-blocks'` import to import `cdk-blocks`.
  5. Rename an `aws-blocks/migrations` directory or set an explicit migrations path, because `DEFAULT_MIGRATIONS_ROOT` is now `./cdk-blocks/migrations`.

  The reserved URL namespace, such as `/aws-blocks/api` and `/aws-blocks/auth/*`, keeps its path, so deployed routes and OAuth callback URLs keep working.

- 0ff1e1f: The Realtime docs state the channel-name limits directly. Channel names have no segment-count or per-segment length limit, and the byte limits are the only size limits.
- e8673cd: The docs and `UnsupportedCompute` errors state that `AsyncJob` and `CronJob` support Lambda and container delivery, while `Realtime` requires default Lambda compute. Omitting container concurrency allows five in-flight deliveries per job per instance, not one per vCPU, and the docs now say so.
- 6d3077e: `Agent`, `AsyncJob`, and `Realtime` compose `KVStore` instead of `DistributedTable`, and a deployed stack updates in place. Every read hides expired job-status records and connection records.
- 10eb382: A server-side subscriber runs its handler once per published message on AWS, as it already did locally. The handler used to run twice when the publish came from the subscriber's own process.
- 6bac1c9: The WebSocket handler rejects a `subscribe` whose channel is not a path that `getChannel()` returns with `{ type: 'error', message: 'Invalid channel' }`. A subscribe without a channel token gets `{ type: 'error', channel, message: 'Unauthorized: missing token' }` from the deployed handler too.

## 0.5.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.

### Patch Changes

- 8cff0bb: The published package now includes `USE-CASES.md`, so the link to it from the README resolves.
- 943d405: Frontend code can import Building Block error constants, such as `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, `LoggingErrors`, and `RealtimeErrors`, to match errors with `isBlocksError`. `CronJobErrors.ScheduleNotSupported` is no longer `undefined` in the browser.
- 943d405: The `cdk` entry of `@aws-blocks/bb-realtime` exports `RealtimeChannelDescriptor`, `SubscribeOptions`, and `DisconnectReason`, so backend code that imports them type-checks.
- 48c35f6: Two Building Blocks that would handle the same Lambda event, or that register the same config key with different values, fail `cdk synth`. Ids such as `orders-a` and `orders_a` collide on the config key, so rename one of the blocks.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 92c4b20: The README "Runtime only" note states that a data method called during CDK synth throws `<Class>.<method>() cannot be called during CDK synth`.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.4.0

### Minor Changes

- da6d4c7: **Breaking: shared Blocks resources are scoped to the `BlocksStack` or `BlocksBackend` instead of the enclosing `cdk.Stack`.** An app that embeds a `BlocksBackend` inside a customer `cdk.Stack` and uses realtime or cron sees those resources replaced on upgrade. For realtime, the WebSocket API URL changes and the stack output key changes from `RealtimeWsUrl` to `BlocksRealtimeWsUrl<hash>`, so update scripts that read that output by name. Single-`BlocksStack` apps see no resource replacement.

### Patch Changes

- 023f02c: An internal refactor routes the remaining per-package errors through core's `blocksError`. Two realtime timeout rejections that were unbranded are now wire-safe.
- 38ce80c: `npm run dev` listens on `127.0.0.1` instead of every interface, and the local realtime WebSocket rejects a client-sent `publish` and checks `Origin`. For a container or remote devbox, set `BLOCKS_DEV_HOST=0.0.0.0`, and publish from the server with `Realtime.publish()`.

## 0.3.0

### Minor Changes

- f1d2cd5: The production Realtime middleware reconnects with exponential backoff and resubscribes every active channel after an unexpected WebSocket drop. Adds an optional `onReconnect` callback to `SubscribeOptions`, fired once the server confirms a channel's resubscribe after a reconnect.
- de3c17c: Adds an optional `refresh` callback to `SubscribeOptions`. When you provide it, a reconnect calls it first and uses the fresh connect and channel tokens, so a subscription can outlive the token TTLs.

### Patch Changes

- 757d4a9: `@aws-blocks/core` forwards the `x-blocks-user-agent` header that native clients send into the AWS SDK user agent, and exports the `installClientUserAgent` SDK middleware. Kotlin callers are attributed first, and Swift and Dart follow.
- cbedb3c: `publish` accepts messages up to 131,072 bytes, the 128 KiB message quota of API Gateway. Before, it rejected payloads above 32 KiB.
- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.

## 0.2.1

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- 6496713: Replaces `registerVpcEndpoint` with `registerVpcGatewayEndpoint` and `registerVpcInterfaceEndpoint`, and reduces `BlocksVpcOptions` to `{ network, subnets?, provisionEndpoints? }`.
- 6496713: A Building Block passes its VPC requirements to the `BuildingBlockScope` constructor, and Blocks creates one shared VPC when a block declares `requiresVpc: true` and you bring none. `Database` accepts an optional `subnets` placement for its Aurora cluster.
- 302090a: The local dev server no longer crashes when a WebSocket client resets its connection during the upgrade.

## 0.2.0

### Minor Changes

- 4a830a6: AsyncJob, CronJob, and Realtime attach their resources to a compute resolved at synth, and fail synth with an `UnsupportedCompute` error on anything but a Lambda compute. `@aws-blocks/core` exports `blocksError(name, message)` and `sanitizeConfigKey(id)`.

### Patch Changes

- c45eb92: **Breaking: `BlocksDefaults` gains three required fields, `logRetention`, `throttling`, and `accessLogging`, and the presets now throttle the API stages and replace the shared handler Lambda log group.**

  To upgrade:

  1. Add the three fields to any hand-written literal `BlocksDefaults` object, which is not needed when you spread a `BlocksPresets` preset.
  2. If your app serves above 1000 rps / 2000 burst in production, raise the limit with `defaults: { ...BlocksPresets.production, throttling: { rateLimit, burstLimit } }`.
  3. Delete the old `/aws/lambda/<fn>` log group manually if you want its history gone.

  Sandbox is capped at 200 rps / 400 burst, and Blocks-managed log groups keep events for `ONE_WEEK` in sandbox and `ONE_YEAR` in production.

## 0.1.5

Dependency updates only.

## 0.1.4

### Patch Changes

- 406ba89: Align local Realtime WebSocket message envelopes with the AWS runtime by using `data` for published messages.

## 0.1.3

### Patch Changes

- 5491cae: Connect tokens use a `$connect` suffix, so they cannot be reused as channel subscription tokens. Channel tokens remain valid as connect tokens.

## 0.1.2

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.

## 0.1.1

### Patch Changes

- 270c049: Ports documentation from the internal staging repo.
- c0558f3: Minor improvements

## 0.1.0

Initial version
