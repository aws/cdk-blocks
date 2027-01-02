# @aws-cdk-blocks/bb-cron-job

## 1.0.1

### Patch Changes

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

- e657fe6: Reject CronJob schedules that EventBridge Scheduler would reject at deploy, in local dev and at synth instead of minutes into `cdk deploy`. A cron expression must set exactly one of day-of-month and day-of-week to `?`, so `cron(0 12 * * MON *)` and `cron(0 0 ? * ? *)` now throw `CronJobErrors.InvalidSchedule`. A day-of-month that no listed month has, such as `cron(0 0 30 2 ? *)`, now throws `CronJobErrors.InvalidSchedule` instead of logging a warning in the local mock. The local mock now throws `CronJobErrors.InvalidTimezone` for `timezone: ''`, as synth already did. A CronJob constructed in the AWS runtime now runs the same schedule and timezone checks as synth, so it rejects the same inputs as the local mock.
- 11a46bd: Fix the local CronJob mock running a cron schedule twice when clocks go back and the scheduled local time repeats. The mock now runs the handler once, at the second occurrence, as EventBridge Scheduler does. Deployed behavior is unchanged.
- 2c2bfed: Keep a long local rate schedule on its existing deadline if the last timer wakes before the scheduled time.
- 3ebe02d: The local `CronJob` mock no longer runs a cron schedule twice for the same slot when its timer fires slightly early.
- 6938505: Reject cron year restrictions in the local mock with `CronJobErrors.ScheduleNotSupported` instead of silently ignoring them and scheduling jobs in the wrong year. Malformed and out-of-range year restrictions throw `CronJobErrors.InvalidSchedule`, and AWS deployment continues to preserve the original schedule expression.
- 4c96c54: Prevent the local CronJob mock from firing past cron slots when the host's clocks go back, even when the schedule uses UTC.
- e1c5c6f: The CronJob local mock now sets `scheduledTime` to the schedule slot, formatted to whole seconds (for example `2026-03-01T00:10:00Z`), as EventBridge Scheduler does. It used to report the moment the local timer ran, with milliseconds.
- 3c9aa01: Speed up local CronJob startup for sparse cron schedules with a time zone by reusing the formatter during each search for the next occurrence. Scheduled times are unchanged.
- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- ae00f24: The test helper that checks every IAM role carries `defaults.permissionsBoundary` and is listed in the IAM report now has one definition in `@aws-cdk-blocks/core` instead of a copy in five packages' tests. Behaviour is unchanged.
- Updated dependencies [62eb34e]
- Updated dependencies [ba17e13]
- Updated dependencies [1e88d52]
- Updated dependencies [42eaaa7]
- Updated dependencies [2fdfac1]
- Updated dependencies [8dbfa78]
- Updated dependencies [4d0a639]
- Updated dependencies [6ddecd9]
- Updated dependencies [722180b]
- Updated dependencies [10e476a]
- Updated dependencies [296e9ee]
- Updated dependencies [8f4d84d]
- Updated dependencies [bdac75d]
- Updated dependencies [0f0c781]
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
- Updated dependencies [e18fc25]
- Updated dependencies [2fa0863]
- Updated dependencies [51cdc0f]
- Updated dependencies [89d006b]
- Updated dependencies [c6cd41c]
- Updated dependencies [8e2da51]
- Updated dependencies [ad0d6e9]
- Updated dependencies [8cf1255]
- Updated dependencies [30298fe]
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
  - @aws-cdk-blocks/bb-async-job@1.0.1
  - @aws-cdk-blocks/bb-container-compute@1.0.1
  - @aws-cdk-blocks/bb-lambda-compute@1.0.1
  - @aws-cdk-blocks/bb-logger@1.0.1

## 1.0.0

The first stable release, with no changes since 1.0.0-rc.2. The notes for every change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/bb-cron-job` 0.x

- The package is now `@aws-cdk-blocks/bb-cron-job`. Install it in place of `@aws-blocks/bb-cron-job`, and change the import specifiers.
- 3ae8592: Run a CronJob on a container compute for long-running jobs.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The docs state that a job with `enabled: false` is deployed in the `DISABLED` state and cannot be triggered by hand. `InvalidSchedule` and `InvalidTimezone` are thrown at construction locally and at synth on deploy.

## 1.0.0-rc.1

### Patch Changes

- e529b00: The README error examples import the error constants and `isBlocksError` from `aws-cdk-blocks`, which works in backend and client code.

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

- 3ae8592: `CronJob` takes the same `compute` and `timeoutSeconds` options as `AsyncJob`. Assign a container `Compute` to run a scheduled job longer than a serverless compute's 15-minute limit.

### Patch Changes

- 777c5a4: In local development, a `CronJob` whose `rate(...)` is longer than about 24.8 days, such as `rate(30 days)`, fires once per interval instead of every millisecond.
- 0ff1e1f: The AsyncJob and CronJob design docs describe the installed version. Batch limits, status tracking, and per-job grants are stated as current behaviour.
- e8673cd: The docs and `UnsupportedCompute` errors state that `AsyncJob` and `CronJob` support Lambda and container delivery, while `Realtime` requires default Lambda compute. Omitting container concurrency allows five in-flight deliveries per job per instance, not one per vCPU, and the docs now say so.
- 8a5726c: Test-only change that checks `defaults.permissionsBoundary` coverage for Auth, Compute, ContainerCompute, CronJob, and Dashboard. No runtime or synth behavior changes.
- 58817b0: The IAM roles AWS Blocks creates scope every service-principal trust to the stack's account with `aws:SourceAccount` and `aws:SourceArn`. Synth warns about a role your app creates without them, and "Service-principal trust" in the `@aws-cdk-blocks/core` README shows how to resolve it.

## 0.4.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- 8565ef7: Adds a `compute` option to `Scope`, which places everything created under it on one `Compute`, and to `CronJob`, serverless only. A `CronJob` or `AsyncJob` whose compute belongs to a different backend fails synth with an error naming the compute.

### Patch Changes

- 72b5fe0: The local mock accepts month names from `JAN` to `DEC` in the cron month field, so schedules like `cron(0 9 1 JAN ? *)` fire locally. Cron field values must be whole integers, so values such as `9am` or `0/15x` throw `InvalidScheduleExpression` instead of being truncated.
- 943d405: Frontend code can import Building Block error constants, such as `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, `LoggingErrors`, and `RealtimeErrors`, to match errors with `isBlocksError`. `CronJobErrors.ScheduleNotSupported` is no longer `undefined` in the browser.
- 48c35f6: Two Building Blocks that would handle the same Lambda event, or that register the same config key with different values, fail `cdk synth`. Ids such as `orders-a` and `orders_a` collide on the config key, so rename one of the blocks.
- 492d744: The local CronJob mock no longer runs a cron job on a date its schedule doesn't match. A schedule with no match within a year, or with a fire time more than about 24.8 days away, waits for the real fire time.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 9aa8ae2: The API docs state that `AsyncJob`'s `maxRetries` counts total delivery attempts including the first, and that `CronJobEvent.jobName` is the CronJob's fully-qualified id. The `DashboardErrors` example compiles and catches `InvalidMetricConfig` where it is thrown.
- ce5dfa9: Adds the `Compute` Building Block, `new Compute(scope, id, { type, ...options })`, where the type is `serverless` or `container`. `AsyncJob({ compute })` runs a job on a container on AWS Fargate, and Blocks provisions one shared VPC per backend for containers.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.3.0

### Minor Changes

- da6d4c7: **Breaking: shared Blocks resources are scoped to the `BlocksStack` or `BlocksBackend` instead of the enclosing `cdk.Stack`.** An app that embeds a `BlocksBackend` inside a customer `cdk.Stack` and uses realtime or cron sees those resources replaced on upgrade. For realtime, the WebSocket API URL changes and the stack output key changes from `RealtimeWsUrl` to `BlocksRealtimeWsUrl<hash>`, so update scripts that read that output by name. Single-`BlocksStack` apps see no resource replacement.

### Patch Changes

- 023f02c: An internal refactor routes the remaining per-package errors through core's `blocksError`. Two realtime timeout rejections that were unbranded are now wire-safe.

## 0.2.2

### Patch Changes

- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.
- 7b7a59f: The EventBridge Scheduler role's trust policy is limited to schedules in the stack's account and region. Hosting removes a redundant CloudFront `kms:Decrypt` statement from the SSE-KMS key policy.

## 0.2.1

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- d7312f9: The CDK tests' stub `Compute` implements the new observability hooks of the `Compute` base class, with no runtime or public API change.

## 0.2.0

### Minor Changes

- 165093b: `CronJob` validates the schedule and timezone at synth and throws `CronJobErrors.InvalidSchedule` or `CronJobErrors.InvalidTimezone` before any infrastructure is created. The local mock throws the new `CronJobErrors.ScheduleNotSupported` for valid `cron(...)` forms it cannot simulate.
- 4a830a6: AsyncJob, CronJob, and Realtime attach their resources to a compute resolved at synth, and fail synth with an `UnsupportedCompute` error on anything but a Lambda compute. `@aws-blocks/core` exports `blocksError(name, message)` and `sanitizeConfigKey(id)`.

## 0.1.5

Dependency updates only.

## 0.1.4

Dependency updates only.

## 0.1.3

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.

## 0.1.2

### Patch Changes

- 4758fd3: Stepped cron ranges such as `0-30/10` stop at their upper bound. Inverted values such as `30-10` and out-of-bounds values such as `100` or `0-100/5` are rejected.

## 0.1.1

### Patch Changes

- c0558f3: Minor improvements

## 0.1.0

Initial version
