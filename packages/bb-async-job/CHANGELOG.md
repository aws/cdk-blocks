# @aws-cdk-blocks/bb-async-job

## 1.0.1

### Patch Changes

- 2fdfac1: `AsyncJob.submit()` and `submitBatch()` now check `delaySeconds` before queueing anything. A value that is not an integer from 0 to 900 throws `AsyncJobErrors.ValidationFailed`, which keeps its name across the RPC boundary. Before, the local mock ran a negative delay immediately and accepted delays above 900 seconds, while on AWS the SQS rejection reached the client as an unnamed 500 error, or from `submitBatch()` as `BatchSubmitFailed`.
- 8dbfa78: Remove an unused `AsyncJobState` type import from the `AsyncJob` mock entry source (`src/index.mock.ts`). The compiled output and the exported types are unchanged; `AsyncJobState` is still re-exported.
- 4d0a639: `AsyncJob.submit()` and `submitBatch()` now throw `AsyncJobErrors.ValidationFailed`, in local dev and on AWS, for a payload that cannot be encoded as JSON (`undefined`, a function, a symbol, a bigint anywhere in the value, or a circular reference) instead of a raw `TypeError` that reached the client as an unnamed 500 error, and the local mock now passes the handler the payload's JSON form, as AWS does, rather than the submitted object.
- 6ddecd9: Reuse validated JSON payloads when enqueuing local AsyncJob batches so a second serialization cannot fail after some jobs have already been queued.
- 722180b: `AsyncJob.submit()` and `submitBatch()` now validate serialized payloads against the Unicode characters SQS accepts and throw `AsyncJobErrors.ValidationFailed` for unsupported characters in local development and on AWS.
- 10e476a: An `AsyncJob` whose scope id contains a character SQS doesn't allow in queue names, such as `.`, now deploys. Its queue and dead-letter queue names replace those characters with `-` and add a short hash of the full id, so ids that differ only there stay distinct. Such a job previously passed synth and then failed the deploy. Any queue name that could already deploy is unchanged, including when the disallowed characters fall past the 80-character cut-off.
- 296e9ee: Make the local AsyncJob tests wait for completed or dead-lettered jobs rather than sleeping for a fixed duration. Delayed-delivery tests check the deadline with a scoped clock for both single and batch submissions. Runtime behavior is unchanged.
- bdac75d: An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

  If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.

  The X-Ray change comes from `@aws-cdk-blocks/bb-tracer`. `aws-cdk-blocks` 1.x accepts newer versions of it, so an app that stays on an earlier `aws-cdk-blocks` also gets the change when its lockfile is refreshed.

- 0f0c781: Preserve unit-test reports by letting AsyncJob and CronJob tests exit naturally and capturing secret and config CLI messages in tests. Runtime behavior is unchanged.
- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 598864b: Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.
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
- Updated dependencies [4e82bd5]
- Updated dependencies [ab6120b]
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
  - @aws-cdk-blocks/bb-container-compute@1.0.1
  - @aws-cdk-blocks/bb-kv-store@1.1.0
  - @aws-cdk-blocks/bb-lambda-compute@1.0.1
  - @aws-cdk-blocks/bb-logger@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.2 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/bb-async-job` 0.x

- The package is now `@aws-cdk-blocks/bb-async-job`. Install it in place of `@aws-blocks/bb-async-job`, and change the import specifiers.

### Since 1.0.0-rc.2

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The docs state that locally a failed delivery is retried at once and an exhausted job is logged, not queued. On AWS the retry wait is `900 + maxBatchingWindowSeconds` seconds on a Lambda compute and about 2 minutes on a container compute.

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

### Patch Changes

- 6423964: Clarify in the README that `maxRetries` counts total deliveries including the first (`3` = one attempt plus two retries), matching the queue's `maxReceiveCount`.
- 3ae8592: A deploy no longer resets the task count of an autoscaled container `Compute` to `minInstances`. A job that is running when its task is stopped gets up to 120 seconds to finish, up from 25 seconds.
- 0ff1e1f: The AsyncJob and CronJob design docs describe the installed version. Batch limits, status tracking, and per-job grants are stated as current behaviour.
- e8673cd: The docs and `UnsupportedCompute` errors state that `AsyncJob` and `CronJob` support Lambda and container delivery, while `Realtime` requires default Lambda compute. Omitting container concurrency allows five in-flight deliveries per job per instance, not one per vCPU, and the docs now say so.
- 6d3077e: `Agent`, `AsyncJob`, and `Realtime` compose `KVStore` instead of `DistributedTable`, and a deployed stack updates in place. Every read hides expired job-status records and connection records.

## 0.3.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- ce5dfa9: Adds the `Compute` Building Block, `new Compute(scope, id, { type, ...options })`, where the type is `serverless` or `container`. `AsyncJob({ compute })` runs a job on a container on AWS Fargate, and Blocks provisions one shared VPC per backend for containers.

### Patch Changes

- a3969b5: A Building Block runtime method called at the top level of a backend module throws `<Class>.<method>() cannot be called during CDK synth` instead of `TypeError: x is not a function`.
- 48c35f6: The `cdk` and `browser` entry points export the names they were missing, so importing them during `cdk synth` or in a browser bundle no longer fails. The `browser` entries add the error constants `AgentErrors`, `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, and `LoggingErrors`.
- 48c35f6: Two Building Blocks that would handle the same Lambda event, or that register the same config key with different values, fail `cdk synth`. Ids such as `orders-a` and `orders_a` collide on the config key, so rename one of the blocks.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 9aa8ae2: The API docs state that `AsyncJob`'s `maxRetries` counts total delivery attempts including the first, and that `CronJobEvent.jobName` is the CronJob's fully-qualified id. The `DashboardErrors` example compiles and catches `InvalidMetricConfig` where it is thrown.
- 8565ef7: Adds a `compute` option to `Scope`, which places everything created under it on one `Compute`, and to `CronJob`, serverless only. A `CronJob` or `AsyncJob` whose compute belongs to a different backend fails synth with an error naming the compute.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.2.3

### Patch Changes

- 3a7eb9e: The `cdk` entry points export the runtime values they were missing, such as `InterruptError` in `@aws-blocks/bb-agent` and `BatchSubmitFailedError` in `@aws-blocks/bb-async-job`. Importing them in a backend file no longer crashes `cdk synth`.
- 023f02c: An internal refactor routes the remaining per-package errors through core's `blocksError`. Two realtime timeout rejections that were unbranded are now wire-safe.

## 0.2.2

### Patch Changes

- 757d4a9: `@aws-blocks/core` forwards the `x-blocks-user-agent` header that native clients send into the AWS SDK user agent, and exports the `installClientUserAgent` SDK middleware. Kotlin callers are attributed first, and Swift and Dart follow.
- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.

## 0.2.1

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- d7312f9: The CDK tests' stub `Compute` implements the new observability hooks of the `Compute` base class, with no runtime or public API change.
- 6496713: Replaces `registerVpcEndpoint` with `registerVpcGatewayEndpoint` and `registerVpcInterfaceEndpoint`, and reduces `BlocksVpcOptions` to `{ network, subnets?, provisionEndpoints? }`.
- 6496713: A Building Block passes its VPC requirements to the `BuildingBlockScope` constructor, and Blocks creates one shared VPC when a block declares `requiresVpc: true` and you bring none. `Database` accepts an optional `subnets` placement for its Aurora cluster.

## 0.2.0

### Minor Changes

- 4a830a6: AsyncJob, CronJob, and Realtime attach their resources to a compute resolved at synth, and fail synth with an `UnsupportedCompute` error on anything but a Lambda compute. `@aws-blocks/core` exports `blocksError(name, message)` and `sanitizeConfigKey(id)`.

## 0.1.5

### Patch Changes

- 5798492: `AsyncJob` batches SQS messages with a default `batchSize: 10`, up from `batchSize: 1`, and a new `maxBatchingWindowSeconds` option with a default of 5. Set `batchSize: 1` and `maxBatchingWindowSeconds: 0` to opt out.
- ca8cfb6: `submitBatch` accepts up to 10,000 payloads and splits them into SQS requests, where it rejected more than 10 with `BatchTooLarge` before. A batch that spans several chunks is not atomic, and the `BatchSubmitFailed` error carries `.jobIds` and `.failed[]` so you can retry only the failed indexes.

## 0.1.4

Dependency updates only.

## 0.1.3

### Patch Changes

- f583c75: Adds opt-in job status tracking to `AsyncJob`. Pass `trackStatus: true`, which provisions one DynamoDB table with a 24 hour TTL, then read a job's states with `getStatus(jobId)` and `waitUntilComplete(jobId, options?)`.

## 0.1.2

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.

## 0.1.1

### Patch Changes

- c0558f3: Minor improvements

## 0.1.0

Initial version
