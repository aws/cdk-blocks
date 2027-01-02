# @aws-cdk-blocks/bb-knowledge-base

## 1.1.0

### Minor Changes

- 64b6201: `KnowledgeBase` accepts a `sourceFormat` option. With `sourceFormat: 'relative'`, `retrieve()` and `asAgentTool()` report each result's `source` as the document key relative to the source root (for example `faq/returns.md`) instead of the `s3://<bucket>/<key>` URI, so results sent to a browser or a model don't reveal the data bucket's name. This matches what local development returns. The default, `'uri'`, keeps the current behaviour.

### Patch Changes

- bdac75d: An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

  If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.

  The X-Ray change comes from `@aws-cdk-blocks/bb-tracer`. `aws-cdk-blocks` 1.x accepts newer versions of it, so an app that stays on an earlier `aws-cdk-blocks` also gets the change when its lockfile is refreshed.

- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- a1898e8: `KnowledgeBase` now applies Bedrock's request limits in local development, so code that passes user input to `retrieve()` fails the same way locally as on AWS: a query longer than 20,000 characters, or a `filter` key longer than 100 characters, throws `KnowledgeBaseErrors.ValidationError` on both runtimes before any search runs (on AWS, before the request reaches Bedrock). On AWS, an over-long filter key now always fails with `ValidationError`; before, depending on the wording of Bedrock's error, it could surface as `InvalidFilter`.
- 1252790: `KnowledgeBase` with a local folder source now starts a new Bedrock ingestion job when a deploy adds, edits or deletes a document. Before, only the first deploy started a job, so Bedrock kept serving the old documents and `isSynced()` returned `true` from that first job. The `StartIngestion` call now carries a fingerprint of the uploaded content as its job description, so a deploy with unchanged documents leaves the template as it is and starts no job. Bedrock runs one ingestion job per data source at a time, so when the previous job is still running, the deploy (or its rollback) now waits for it at `StartIngestion`, then starts the new job, instead of failing or leaving the stack in `UPDATE_ROLLBACK_FAILED`. It waits up to 45 minutes; after that the deploy finishes without a new job. A new `IngestionStatus` stack output per knowledge base says whether a job was started and, if not, gives the `aws bedrock-agent start-ingestion-job` command to run. `StartIngestion` is now a `Custom::BlocksKnowledgeBaseIngestion` resource backed by one provider per stack, so the first deploy after upgrading replaces the old `Custom::AWS` resource. An `s3://` source is unchanged: after you change its objects, start a sync yourself.
- a88a277: `KnowledgeBase.retrieve()` no longer stays slow for the life of the process after Bedrock throttles it once. Parallel calls run at full speed again 30 seconds after the last throttle; before, five parallel calls could take seconds instead of about 100 ms. While throttling continues, calls are paced as before, and a throttled call is now tried up to four times instead of three. A call that Bedrock throttles on every attempt therefore takes longer to fail.
- e452bb3: Make the local `waitUntilSynced()` mock reject with an already-aborted `AbortSignal`, matching the AWS runtime cancellation contract.
- 9f3dcff: `KnowledgeBase.retrieve()` now checks its `filter` before searching, in local development and on AWS, and rejects a filter that would not narrow the search with `KnowledgeBaseValidationError`. That covers `filter: null`, `filter: {}`, a key without a condition object, an operator other than `equals`, and an `equals` that is missing, not a string, or empty. Before, `null` and `{}` ran an unfiltered search on both runtimes, the local mock matched a condition without `equals` against every document that lacked the key, and AWS sent that condition to Bedrock without a value. Omitting `filter` (or passing `undefined`) still searches the whole knowledge base. Code that passed `filter: {}` or an `equals: ''` condition was previously accepted and now throws; omit `filter` to search everything. `asAgentTool()` uses the same check.
- c8c979c: In local development, `KnowledgeBase` now reads string attributes from a `.metadata.json` file in Bedrock's simplified format (`"category": "deployment"`). Before, the mock dropped them without a message, so a `filter` on such a key returned no results locally. Number, boolean, and list attributes are still left out locally. Editing a `.metadata.json` file now also rebuilds the local cache; before, the old metadata stayed until a document changed.
- a35c102: In local development, when `KVStore` can't save its data file and can't remove its temporary file either, the error you see is now the one from the save. The `KnowledgeBase` design notes say which throttling failure rates come from a model of Bedrock.
- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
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
  - @aws-cdk-blocks/bb-logger@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.1 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0 and 1.0.0-rc.1.

### Changes since `@aws-blocks/bb-knowledge-base` 0.x

- The package is now `@aws-cdk-blocks/bb-knowledge-base`. Install it in place of `@aws-blocks/bb-knowledge-base`, and change the import specifiers.
- d51b8ee: Add `KnowledgeBase.asAgentTool()`, which returns a search tool for an Agent's `tools` callback.

### Since 1.0.0-rc.1

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.1

### Patch Changes

- e529b00: The README error examples import the error constants and `isBlocksError` from `aws-cdk-blocks`, which works in backend and client code.
- fbe48c5: Local data moved from `.bb-data/{fullId}/` to `.cdk-blocks/local/data/{fullId}/`, and existing data is copied over on first use. The `@aws-cdk-blocks/core` changelog has the upgrade steps.
- 6b1086b: The `Agent` and `KnowledgeBase` READMEs are corrected and reorganized. Model presets and Bedrock access for `Agent` moved to `MODELS.md`, which ships in the package.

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

- d51b8ee: Adds `KnowledgeBase.asAgentTool()`, which returns a search tool for an Agent's `tools` callback. A required `filter` callback derives the metadata filter from the per-call tool context, and the tool is marked `untrustedOutput: true`.

### Patch Changes

- 5f55dac: Docs and editor hover text point at `Auth` instead of the removed `AuthBasic`, `AuthCognito`, and `AuthOIDC`. The `aws-cdk-blocks` README adds a "Choosing a sign-in method" table.
- 0ff1e1f: The KnowledgeBase docs state that `isSynced()` returns `true` without an ingestion job when the handler config has no data source id.
- 287be20: `IngestionFailedException` from `isSynced()` and `waitUntilSynced()` has a fixed message, and Bedrock's `failureReasons` go to the server log and the error's `cause`. If your server code read the reasons from `err.message`, read `failureReasons` from `err.cause` instead, and treat it as optional.
- 6d3077e: Docstrings, READMEs, and design notes that pointed at `DistributedTable` describe `KVStore` with a `schema` and a `key`.
- 58817b0: The IAM roles AWS Blocks creates scope every service-principal trust to the stack's account with `aws:SourceAccount` and `aws:SourceArn`. Synth warns about a role your app creates without them, and "Service-principal trust" in the `@aws-cdk-blocks/core` README shows how to resolve it.

## 0.3.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.

### Patch Changes

- d1d129f: Adds `untrustedOutput: true` for a tool, so the model treats the result as data, and a `guardrail` option on a Bedrock `ModelConfig` that attaches an Amazon Bedrock guardrail. `ModelConfig.guardrails` is deprecated because no provider ever applied it, and the agent logs a warning when it is set.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 27c35e5: The docs state that `Secret` reads pick up rotated values after `cacheTtlSeconds`, not only on cold start, and that `EmailClient` validates recipient and size limits on AWS too. Other fixes cover the `useChat` anchor, `Pipeline` connection ARN examples, and the `KnowledgeBase` mock's chunking.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.2.6

### Patch Changes

- 92fa27b: Internal refactor that creates named errors through `@aws-blocks/core`'s `blocksError`. No behavior change.
- 023f02c: An internal refactor routes the remaining per-package errors through core's `blocksError`. Two realtime timeout rejections that were unbranded are now wire-safe.
- 2be3318: Test-only change. The `bb-knowledge-base` CDK test stub grants through the shared `executionRole` like the Building Block does.

## 0.2.5

### Patch Changes

- 757d4a9: `@aws-blocks/core` forwards the `x-blocks-user-agent` header that native clients send into the AWS SDK user agent, and exports the `installClientUserAgent` SDK middleware. Kotlin callers are attributed first, and Swift and Dart follow.
- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.

## 0.2.4

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- 6496713: Replaces `registerVpcEndpoint` with `registerVpcGatewayEndpoint` and `registerVpcInterfaceEndpoint`, and reduces `BlocksVpcOptions` to `{ network, subnets?, provisionEndpoints? }`.
- 6496713: A Building Block passes its VPC requirements to the `BuildingBlockScope` constructor, and Blocks creates one shared VPC when a block declares `requiresVpc: true` and you bring none. `Database` accepts an optional `subnets` placement for its Aurora cluster.

## 0.2.3

### Patch Changes

- 64ddd74: The CDK tests call `finalizeConfigRegistry` with its new `(root, executionRole, computes)` signature, a test-only change.

## 0.2.2

### Patch Changes

- 309a236: Data and auth blocks grant permissions to the shared Blocks execution role instead of the handler function. The effective runtime permissions are identical.
- de4f209: `KnowledgeBase.retrieve` rejects a fractional or non-finite `maxResults` with `KnowledgeBaseErrors.ValidationError` in both the mock and AWS runtimes, before any search or Bedrock request.

## 0.2.1

### Patch Changes

- 7b4c62d: **Breaking: `BlocksStack.create` and `BlocksBackend.create` require a `defaults` field.** Pass `defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production`, which replaces the `RemovalPolicies`/`SandboxDisableDeletionProtection` mixin. A per-block option still wins over `defaults`. The experimental `hardening` prop is removed with its `resolve*` helpers.
- edbf1aa: The ingestion custom resource sets `installLatestAwsSdk: false`, which removes roughly 15-30s of cold start from the provider Lambda. Expect one ingestion job to start on the first deploy after upgrading.

## 0.2.0

### Minor Changes

- b6fb281: Adds `isSynced()` and `waitUntilSynced()` to KnowledgeBase, which tell whether the data source's most recent ingestion job is complete. `waitUntilSynced()` polls until synced and throws `KnowledgeBaseTimeoutException` on timeout or `IngestionFailedException` on a failed job.

### Patch Changes

- b6fb281: On a `removalPolicy: 'destroy'` or sandbox teardown, the S3 Vectors bucket and index are deleted alongside the data bucket instead of being left behind. Otherwise they are retained.

## 0.1.3

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.
- f24d3c3: Bedrock `ValidationException`s that are not filter-related surface as `KnowledgeBaseValidationError` instead of `InvalidFilterException`. If you catch `InvalidFilterException` to handle generic query-validation failures, add handling for `KnowledgeBaseValidationError`.

## 0.1.2

### Patch Changes

- 18880ff: Minor test improvements

## 0.1.1

### Patch Changes

- c0558f3: Minor improvements

## 0.1.0

Initial version
