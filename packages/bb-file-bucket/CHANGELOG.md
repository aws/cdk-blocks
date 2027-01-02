# @aws-cdk-blocks/bb-file-bucket

## 1.1.0

### Minor Changes

- 50fc4a6: Handle `FileBucketErrors.BatchIncomplete` when `FileBucket.deleteBatch()` receives individual deletion failures in an HTTP 200 response. The error reports the affected chunk's start index and size, failed count, and completed chunk count. Successful deletions remain applied and later chunks are left unattempted.
- 10e476a: feat(bb-file-bucket): run a handler when an object is created (`onObjectCreated`)

  `FileBucket` takes a new `onObjectCreated: { prefix?, suffix?, handler }` option. The handler runs in the background after an object lands in the bucket, including uploads that go straight to S3 through `putUrl()` or `createUploadHandle()`, `restoreVersion()`, and writes by any other client. It receives `{ path, size, versionId }`; `versionId` is set on versioned buckets (the default) and absent with `versioned: false`.

  - On AWS, S3 sends `ObjectCreated` notifications, filtered by `prefix`/`suffix`, to a dedicated SQS queue that the backend's compute consumes, as it does for an `AsyncJob`. Only this bucket, in this account, can send to the queue. A handler that throws is retried, up to 3 attempts in total, and the event then moves to a dead-letter queue.
  - `prefix` and `suffix` can contain spaces and other special characters: they are URL-encoded the way S3 encodes keys, which is the form S3 matches filters against. The handler runs for the same keys on AWS as locally: a key that matches only in its encoded form (suffix `1` and key `report!`, encoded `report%21`) is dropped before the handler.
  - Locally, every matching write runs the handler asynchronously, with the same retry count.
  - Delivery is at least once and unordered: handlers must tolerate duplicates and reordering. The README shows reading the notified version with `get(path, { versionId })` and keying outputs by path and version.
  - `event.path` is always a key FileBucket accepts: an object another client wrote under a key FileBucket rejects (such as one with a newline) fails with `ValidationFailed` before the handler runs and ends up in the dead-letter queue.
  - A folder marker (a key ending in `/`, such as the empty object the S3 console creates for "Create folder") doesn't run the handler and isn't retried; a warning is logged.
  - A handler that writes into its own bucket under a key matching the filter triggers itself; the README shows how to avoid that.
  - Not supported on a bucket wrapped with `FileBucket.fromExisting`; that combination fails synth and the local mock.

  Buckets without `onObjectCreated` provision nothing new. `@aws-cdk-blocks/bb-file-bucket` now depends on `@aws-cdk-blocks/bb-async-job`. `aws-cdk-blocks` re-exports `ObjectCreatedOptions`, `ObjectCreatedEvent` and `ObjectCreatedContext`.

### Patch Changes

- 8ab98f2: The local `FileBucket` mock now treats a key that is only a prefix of other keys as missing, matching AWS. With only `docs/readme.txt` written, `get('docs')` and `get('docs', { versionId: 'readme.txt' })` return `null` instead of throwing `EISDIR`, and `restoreVersion('docs', ...)` throws `VersionNotFound`.
- bdac75d: An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

  If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.

  The X-Ray change comes from `@aws-cdk-blocks/bb-tracer`. `aws-cdk-blocks` 1.x accepts newer versions of it, so an app that stays on an earlier `aws-cdk-blocks` also gets the change when its lockfile is refreshed.

- 95bfa10: On AWS, `FileBucket.listVersions(path)` no longer reads the versions of every other key that starts with `path`, so listing `img1` in a bucket that also holds `img10`, `img11` and so on takes at most one more S3 request than `img1` alone needs.
- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- 5290e0a: The client response middleware of `Realtime` and `FileBucket` now keeps every own JSON key of an API response, including `__proto__`, as an ordinary data property, and every object it returns has `Object.prototype` as its prototype. Channel and file descriptors still hydrate into live client handles. Apps need no changes.
- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- 23386c6: Removed code nothing uses: a compiled file in `@aws-cdk-blocks/bb-file-bucket` that its exports never pointed to, and a development-only dependency of `@aws-cdk-blocks/bb-agent`. Imports, including `@aws-cdk-blocks/bb-file-bucket/mock-middleware`, work as before.
- e810a67: `FileBucket` writes its `corsRules` origins in lower case, the case a browser sends in its `Origin` header. An ALB door's `HostingUrl` keeps the capitals of the load balancer's DNS name, and S3 compares `AllowedOrigin` case-sensitively, so a bucket CORS rule with that URL copied from `HostingUrl`, as the FileBucket README says to, blocked every upload and download from the page. The Hosting README now says the ALB URL keeps its capitals.
- ab336e7: In local development, presigned URLs now handle conditional and range requests like S3. A download sends an `ETag` and answers `If-Match`, `If-None-Match` and a single `Range`. An upload with `If-None-Match: *` returns 412 instead of overwriting an existing file. An upload with `If-Match` returns 412 when the file has another `ETag`, and 404 when there is no file.
- 1a5af9b: The local dev file server now reads objects through `FileBucket.get()` instead of reading the mock's files itself. A download URL for a key that is only a directory of the mock's storage (`dir` when `dir/x.txt` exists) now returns 404; before, it ended the dev server process with an uncaught `EISDIR`. Two other local answers change: a `versionId` added by hand to the URL of a bucket that is not versioned returns the current object instead of 404, and a download for a bucket that is not registered returns 500, as an upload does. A write to a key that has a folder where its file would go now fails with `ValidationFailed` (HTTP 400 from the dev server) and stores nothing; before, it failed with `EISDIR` and left the metadata of the refused body behind, and on a versioned bucket a version of it. A file URL with a malformed percent escape now returns 400 instead of ending the process.
- 9918a17: The local FileBucket mock now keeps delete markers in a versioned key's history. After uploading, deleting, and re-uploading a key, permanently deleting the newest version makes the earlier delete marker current again, so `get()` returns `null`, `scan()` omits the key, and no data version is reported as current, matching S3.
- 5bb9e0b: The local `FileBucket` mock no longer applies the bucket's current `allowedContentTypes` / `maxUploadBytes` upload constraints to `restoreVersion()`. Restoring a version stored before the constraints were lowered now works locally, matching the AWS runtime's CopyObject; the constraints still apply to new uploads.
- e973876: `FileBucket.scan()` in local development now lists keys in UTF-8 byte order, matching a general-purpose S3 bucket.
- cf4e705: FileBucket now rejects object keys and scan prefixes containing unpaired surrogates with `ValidationFailed`. This prevents a local write from changing a different key before `onObjectCreated` fails to encode the filename.
- 1ecd06a: Give new local FileBucket versions UUID-suffixed IDs so re-uploading or restoring after permanent deletion does not reuse saved version references, including across dev-server restarts. Preserve existing numeric version files, metadata, download URLs, and equal-timestamp ordering without a migration or persistent counter. References already reused by an older mock cannot be repaired retroactively. The AWS runtime is unchanged.
- 4adebcd: The local FileBucket server now honors byte ranges regardless of capitalization. A request for `Range: Bytes=2-5` returns the same four bytes as `Range: bytes=2-5`.
- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 598864b: Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.
- f9a6e94: Remove test assertions that duplicate what each test already checks about the current behavior. Tests only; no behavior change.
- 590ae95: The S3 server access log bucket used by `FileBucket` and by the core config bucket is now defined in one shared helper, so the two cannot drift apart. The synthesized templates are unchanged.
- 4a999ab: Internal helpers that were only used inside their own file are no longer exported from that file. Nothing reachable through a package entry point changed.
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
  - @aws-cdk-blocks/bb-logger@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.2 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/bb-file-bucket` 0.x

- The package is now `@aws-cdk-blocks/bb-file-bucket`. Install it in place of `@aws-blocks/bb-file-bucket`, and change the import specifiers.
- 7c23ab9: Upload URLs carry signed constraints, download disposition is opt-in, key validation is stricter, and invalid input returns 400.
- 072c3ff: An unrecognized `encryption` value on `KVStore` or `FileBucket` fails the synth instead of falling back to the default key.

### Since 1.0.0-rc.2

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The docs state that no method throws `FileBucketErrors.FileNotFound` or `FileTooLarge`. `get()` returns `null` for a missing file, and an upload over `maxUploadBytes` throws `ValidationFailed`.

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

- 7c23ab9: **Breaking: `putUrl()` and `createUploadHandle()` always sign a `Content-Type`, which is `application/octet-stream` when you pass no `contentType`.**

  To upgrade:

  1. Pass to `putUrl()` the `contentType` the client will send, or send `Content-Type: application/octet-stream` with the upload.
  2. Pass `contentType: file.type` to `createUploadHandle()` to keep storing the browser's file type.
  3. Allow `Content-Type` in the `allowedHeaders` of your `corsRules`.

  Also adds the `contentLength`, `attachment`, `allowedContentTypes`, and `maxUploadBytes` options, validates keys more strictly, and answers `ValidationFailed` with HTTP 400 instead of 500.

- 072c3ff: An unrecognized `encryption` value on `KVStore` or `FileBucket` fails the synth instead of emitting an `UnknownEncryption` warning and falling back to the AWS-managed key. If you hit the error, correct the value.

### Patch Changes

- c67048e: **Breaking: `Database` from `@aws-cdk-blocks/bb-database` is the only SQL Building Block, and `@aws-blocks/bb-data`, `@aws-blocks/bb-distributed-data`, and `@aws-blocks/data-common` are removed.**

  To upgrade:

  1. Import `Database`, `DatabaseCluster`, `DatabaseErrors`, and `sql` from `aws-cdk-blocks`.
  2. To keep an old `@aws-blocks/bb-data` cluster, make that line a `LegacyDatabaseCluster` and put a `Database` with a new id on it.
  3. Replace `DistributedDatabase` with a `Database` of the same id, which keeps its cluster.
  4. Replace `Database.fromExisting()` with `DatabaseCluster.fromExisting()`, passed as `cluster`.
  5. Replace `withRLS()` with `asUser()` or `asRole()`, and use `DatabaseDialect` from `@aws-cdk-blocks/bb-database/kysely` for Kysely.
  6. Store the connection string of an existing database with `npm run db -- connect --stage <stage>`, not a `*_DB_URL` or `*_CONNECTION_STRING` environment variable.

  Data is not moved, and `crud()`, `ensureSecrets`, and the `npm run db` commands `pull` and `generate-types` are removed.

- e8e3262: Brand the `ValidationFailed` error thrown for an invalid object key so its name and message reach RPC clients instead of a generic internal error.
- eacc87e: Local file server now returns 404 `NoSuchKey` for presigned GETs of a versioned key whose current version is a delete marker, matching S3 and `get()`.
- 94d5900: The production settings of `FileBucket` live in a `PRODUCTION.md` next to the block's `README.md`, which links to it. It covers access logging, KMS encryption, Object Lock, scaling, and cost.

- 703238f: **Breaking: the scaffolded backend folder is `cdk-blocks/`, not `aws-blocks/`.**

  To upgrade:

  1. Rename the `aws-blocks/` directory to `cdk-blocks/`.
  2. Change the `"workspaces"` entry that names it.
  3. Change the `"name"` in its `cdk-blocks/package.json` to `cdk-blocks`.
  4. Change every `from 'aws-blocks'` import to import `cdk-blocks`.
  5. Rename an `aws-blocks/migrations` directory or set an explicit migrations path, because `DEFAULT_MIGRATIONS_ROOT` is now `./cdk-blocks/migrations`.

  The reserved URL namespace, such as `/aws-blocks/api` and `/aws-blocks/auth/*`, keeps its path, so deployed routes and OAuth callback URLs keep working.

- 9d69412: The docs state that session cookies default to `SameSite=Lax`, that an `inferenceOnly` agent still creates its S3 session bucket, and that `objectLock` can be added to a deployed `FileBucket` as an in-place update.
- d01c34c: The FileBucket README's access-control examples construct `new Auth(scope, 'auth')` instead of the removed `AuthBasic`. For frontend code and tests, the scaffolded `AGENTS.md` says to import `ApiError` and `isBlocksError` from `aws-cdk-blocks/client`.
- 0ff1e1f: The FileBucket design doc describes the installed version. The versioning, bucket-name, and access-log decisions describe today's defaults.
- 8fb67ec: Deleting the newest stored version in a local FileBucket makes the next stored version the current body and metadata, or removes the current copies when none remain.
- 11877b6: The FileBucket docs state that `get()` always downloads the whole body and is the only call that returns `contentType` and `metadata`. `scan()` returns `size` and `lastModified` without the body.
- 77c2c75: The README has a new "Changing Metadata" section. FileBucket object metadata is set when the object is written, each `put()` replaces it, and a `put()` without `metadata` leaves none.
- f643a76: Return HTTP 404 for local presigned downloads of unknown or permanently deleted file versions instead of serving the current file's content.
- 6d3077e: Docstrings, READMEs, and design notes that pointed at `DistributedTable` describe `KVStore` with a `schema` and a `key`.

## 0.4.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- 9c96135: Adds `encryption` and `objectLock` options to `FileBucket`, and `BlocksDefaults.storageAccessLogging` for S3 server access logging on every `FileBucket`. With Object Lock, `putUrl()` and `createUploadHandle()` throw `FileBucketErrors.PresignedUploadUnsupported`, so upload with `put()`.

### Patch Changes

- ee69cd7: The docs say that `corsRules` is required for browser uploads and downloads. Without it, uploads and downloads that work under `npm run dev` fail after you deploy to a sandbox or production stack.
- 943d405: Frontend code can import Building Block error constants, such as `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, `LoggingErrors`, and `RealtimeErrors`, to match errors with `isBlocksError`. `CronJobErrors.ScheduleNotSupported` is no longer `undefined` in the browser.
- 943d405: The `cdk` entry of `@aws-blocks/bb-file-bucket` exports the types that were missing from it, such as `FileVersionInfo`, `FileDownloadClient`, and `FileUploadClient`, so backend code that imports them type-checks.
- a3969b5: A Building Block runtime method called at the top level of a backend module throws `<Class>.<method>() cannot be called during CDK synth` instead of `TypeError: x is not a function`.
- 48c35f6: The `cdk` and `browser` entry points export the names they were missing, so importing them during `cdk synth` or in a browser bundle no longer fails. The `browser` entries add the error constants `AgentErrors`, `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, and `LoggingErrors`.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 0ee86e1: `getUrl`, `putUrl`, and upload and download handles reject expiration values that are not whole seconds between 1 and 604800 with `ValidationFailed`.
- 48c35f6: `FileBucket` no longer fails `cdk synth` when its derived S3 bucket name is longer than 63 characters. It shortens such a name to the start of the name plus `-` and an 8-character hash, and names that already fit are unchanged.
- ea57feb: Corrects three JSDoc comments. The `EmailErrors` example passes `send()` a single message object, `Secret` examples that call `put()` pass `allowRuntimeWrite: true`, and an omitted `FileBucket` `removalPolicy` inherits the stack's `BlocksDefaults.removalPolicy`.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.3.1

### Patch Changes

- 92fa27b: Internal refactor that creates named errors through `@aws-blocks/core`'s `blocksError`. No behavior change.

## 0.3.0

### Minor Changes

- 1f8a412: **Breaking: on AWS, FileBucket now rejects invalid object keys with `ValidationFailed`, as it already did in local dev.** A key is invalid when it is empty, has a leading slash, or contains an empty path segment, ASCII control characters, or a `..` or `.` path segment. If your app already stored objects under such keys, re-key those objects before upgrading.

### Patch Changes

- fa0406b: Moves the synth-time option guards of `FileBucket` into a shared `validation.ts` that the CDK and mock constructors both call, with no behavior change.
- 251aed2: On AWS, `get()` returns `null` and `delete()` is a no-op for an unknown `versionId`, as in the mock. `restoreVersion()` throws the new `FileBucketErrors.VersionNotFound`.
- 757d4a9: `@aws-blocks/core` forwards the `x-blocks-user-agent` header that native clients send into the AWS SDK user agent, and exports the `installClientUserAgent` SDK middleware. Kotlin callers are attributed first, and Swift and Dart follow.
- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.

## 0.2.1

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- 6496713: Replaces `registerVpcEndpoint` with `registerVpcGatewayEndpoint` and `registerVpcInterfaceEndpoint`, and reduces `BlocksVpcOptions` to `{ network, subnets?, provisionEndpoints? }`.
- 6496713: A Building Block passes its VPC requirements to the `BuildingBlockScope` constructor, and Blocks creates one shared VPC when a block declares `requiresVpc: true` and you bring none. `Database` accepts an optional `subnets` placement for its Aurora cluster.

## 0.2.0

### Minor Changes

- 1b66571: **Breaking: `FileBucket` turns versioning on by default, removes the `logRetentionDays` option, and rejects a wildcard CORS origin with a mutating method at synth.**

  To upgrade:

  1. Set `versioned: false` on a bucket that must stay non-versioned, because versioned buckets keep noncurrent versions for `noncurrentVersionExpirationDays` days, `90` by default.
  2. Remove `logRetentionDays`, because access-log retention now follows `BlocksDefaults.logRetention`.
  3. Give explicit origins to any CORS rule that combines `'*'` with `PUT`, `POST`, or `DELETE`.

  Every provisioned bucket also sets `enforceSSL: true`, and an omitted `removalPolicy` falls back to `BlocksDefaults.removalPolicy`.

## 0.1.5

### Patch Changes

- 309a236: Data and auth blocks grant permissions to the shared Blocks execution role instead of the handler function. The effective runtime permissions are identical.

## 0.1.4

Dependency updates only.

## 0.1.3

### Patch Changes

- bd59e60: The local dev file server serves downloads with `X-Content-Type-Options: nosniff` and `Content-Disposition: attachment`, so an uploaded `text/html` or SVG file no longer runs inline. A per-process random value replaces the hardcoded HMAC secret that signs presigned-URL tokens.

## 0.1.2

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.

## 0.1.1

### Patch Changes

- 270c049: Ports documentation from the internal staging repo.
- c0558f3: Minor improvements

## 0.1.0

Initial version
