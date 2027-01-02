# @aws-cdk-blocks/bb-kv-store

## 1.1.0

### Minor Changes

- 619f567: The local mock of `KVStore` and `LegacyKVStore` reads the environment variable `BLOCKS_KV_MOCK_IN_MEMORY`. Set to `1` or `true`, the mock loads `store.json` and never writes it, for a test suite or a seed script that makes many writes: each write puts the whole store in the file, so 8,000 writes one after the other take about 32 s with the file and 0.1 s without it. The default is unchanged.
- adcc277: Add `appendToList(key, field, items)` to `KVStore`. It appends items to a list field of a stored object value in one atomic step and returns the new list, so two callers that append at the same time no longer lose an append to a `get` and `put` of the whole value. On AWS it is one DynamoDB `UpdateItem` with `list_append`; the local mock applies the same change with no `await` between its read and its write.

  The key must hold a value: a key with no value throws `ConditionalCheckFailedException` (409, not retriable), so a stored value keeps passing the schema. A field that is absent starts as an empty list. With a `schema`, the items are validated against the schema of the field before the call. Items the AWS SDK cannot send to DynamoDB, such as `NaN` or a `Date`, throw `ValidationFailedException` in both runtimes. The field cannot be a key field, an indexed field, or the `ttl` field, and the TypeScript types accept only list fields and their element type.

- 3e49417: feat(bb-kv-store): `KVStore.increment()` adds to a number field atomically

  `increment(key, field, { by, ifExists })` adds `by` (a safe integer, default
  `1`, negative to subtract) to one top-level number field of a value and returns
  the new value. Concurrent calls lose no update, so a counter no longer needs a
  `get` followed by a `put`. On AWS it is one DynamoDB `UpdateItem` with `ADD`;
  the local mock reads, checks and writes the item in one step.

  An absent item is created with the key and the field alone when the schema
  accepts that value, or when the store has no schema. When the schema needs more
  fields, or with `{ ifExists: true }`, `increment` only updates an item that
  exists and throws `ConditionalCheckFailedException` (409, not retriable) for an
  absent key. A field that is not a number field of the store, or a `by` that is
  not a safe integer, is `InvalidQueryException`; a stored field that is not a
  number, or a stored value that is not an object, is `ValidationFailedException`.
  The field type is checked at compile time too: only the number fields of the
  value, other than the key fields, are accepted.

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

- 3859e47: On AWS, `KVStore` `getBatch`, `putBatch` and `deleteBatch` now send up to 16 DynamoDB requests at a time instead of one after another, share that limit between parallel batch calls on one store, and slow down while DynamoDB throttles, so a large batch finishes much sooner, and when a request fails the entries already written are no longer always the first ones of the batch.
- d26646e: In local development, a dev server killed while `KVStore` writes its data file no longer leaves the file cut short, which made the store empty at the next start. The store now writes a temporary file and renames it over `store.json`. Deployed apps are not affected.
- cd5cbb5: In local development, a failed `KVStore.put()` no longer leaves the rejected value in memory where a later write could save it to disk.
- a35c102: In local development, when `KVStore` can't save its data file and can't remove its temporary file either, the error you see is now the one from the save. The `KnowledgeBase` design notes say which throttling failure rates come from a model of Bedrock.
- 82bc015: `KVStore` cursors now carry a tag of the store that issued them, so `query()` and `scan()` reject a cursor from another store with the same key shape with `InvalidQueryException`, while cursors issued by 1.0.0 are still accepted.
- 101b18c: `KVStore` now rejects an index name that DynamoDB doesn't accept (3 to 255 characters, each a letter, a digit, `_`, `-` or `.`). The constructor throws `KVStoreErrors.InvalidQuery`, naming the store, the index and the rule, both locally and at synth. Before, such a name worked locally and passed synth, and the deploy then failed minutes in.
- cba02e7: Fix building the package from source on a Windows (CRLF) checkout: the README snippet check now reads `README.md` with LF line endings. No runtime change.
- 4ebc833: In a sandbox, a KVStore index change that DynamoDB refuses no longer leaves the stack without its table. The index manager now checks index names before it deletes the table and, if DynamoDB refuses the new table or the wait for the delete fails, creates the table again with its previous indexes and settings and writes its items back before it fails. The next deploy with the cause fixed then works. Status checks after the delete are tried again on throttling and 5xx errors, the SDK retries `LimitExceededException` (too many table operations at once in the account), and a `CreateTable` answered with `ResourceInUseException` is checked before anything else is created or written, so a table created by a call whose response was lost gets its items back.
- 1ed6e32: The `KVStore` tests no longer depend on an expiry date in January 2027. Behavior is unchanged.
- e9f4af0: `KVStore` now throws a named `ValidationFailedException`, on the mock and on AWS, for a value, number key, condition operand or `ttlSeconds` that the AWS SDK cannot send to DynamoDB (such as `NaN`, `Infinity`, a `Date`, a symbol or a number outside the safe integer range), where AWS previously returned a 500 with no error name, and the mock now also rejects such a number key or query operand on `get`, `delete` and `query`, which it previously accepted.
- 2de6d30: Type the list that KVStore `appendToList()` returns as the stored list, using the input type of the schema, so a schema that transforms or brands its values no longer gives a type the value does not have. A schema that only brands its list items now returns the unbranded item type.
- 572ac31: Return schema-transformed arrays from KVStore reads while preserving undeclared stored fields outside those arrays.
- 8cf1255: The logs of the Lambdas that run custom resources during a deploy now expire. These Lambdas are the provider framework functions for `AppSetting` secrets, `Database` migrations and `KVStore` indexes, plus Hosting's ISR tag-table seed and route-store writer. They used to log to `/aws/lambda/<function>`, which Lambda creates with no retention, so those logs were kept forever. Each one now logs to a log group the stack creates and deletes.

  - `AppSetting`, `Database` and `KVStore`: the retention is `defaults.logRetention`.
  - Hosting's ISR tag-table seed: the retention is `compute.logRetention`, or two weeks by default, the same as the revalidation worker. Its handler moves to the same log group.
  - Hosting's route-store writer: the retention is one month. Its handler moves to the same log group.

  The roles of these Lambdas, and of the handlers they call, now deny `logs:CreateLogGroup`, as `Auth`'s deploy-time Lambdas already did. A log line flushed after the stack has deleted a group can no longer recreate that group, with no retention, outside the stack.

  Upgrading doesn't adopt or delete the `/aws/lambda/<function>` log groups that these Lambdas already created on a deployed stack. Those groups still keep their logs forever and stay behind when the stack is deleted. After upgrading, set a retention on them or delete them. Their names are `/aws/lambda/` followed by the function name, which CloudFormation usually starts with the stack name.

- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 42e947d: The links to the design decisions in the `DESIGN.md` of `@aws-cdk-blocks/auth-common` and `@aws-cdk-blocks/bb-kv-store` now open on GitHub. They pointed at a file outside the published package, so they were dead on npm and in `node_modules`.
- 4a999ab: Internal helpers that were only used inside their own file are no longer exported from that file. Nothing reachable through a package entry point changed.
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

The first stable release. The changes since 1.0.0-rc.2 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/bb-kv-store` 0.x

- The package is now `@aws-cdk-blocks/bb-kv-store`. Install it in place of `@aws-blocks/bb-kv-store`, and change the import specifiers.
- 072c3ff: An unrecognized `encryption` value on `KVStore` or `FileBucket` fails the synth instead of falling back to the default key.
- c672712: Add a `consistentRead` option to `get()`.
- 6d3077e: `KVStore` is the only key-value block: `DistributedTable` is folded in. A store of release 0.4.0 or earlier needs `LegacyKVStore`. See "Upgrade from release 0.4.0 or earlier" in the `bb-kv-store` README.

### Since 1.0.0-rc.2

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The docs state that there is no atomic increment, and the conditional-writes section shows two ways to keep a concurrent counter. The transaction pointer names `transaction()` on `Database`.

## 1.0.0-rc.1

### Patch Changes

- fbe48c5: Local data moved from `.bb-data/{fullId}/` to `.cdk-blocks/local/data/{fullId}/`, and existing data is copied over on first use. The `@aws-cdk-blocks/core` changelog has the upgrade steps.
- e529b00: A sandbox table that the index manager recreates keeps its encryption key, TTL, tags, point-in-time recovery, stream, and table class, and a `protection: 'locked'` table is no longer deleted. A key from `KVStore.fromKmsKey()` must allow the index manager's role in its key policy.
- c9d73a8: The `KVStore` and `Database` README examples import from `aws-cdk-blocks`, so a copied example compiles in a scaffolded app. Import the `/kysely` and `/testing` entry points from `@aws-cdk-blocks/bb-database` as before.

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

- 072c3ff: An unrecognized `encryption` value on `KVStore` or `FileBucket` fails the synth instead of emitting an `UnknownEncryption` warning and falling back to the AWS-managed key. If you hit the error, correct the value.
- c672712: `KVStore.get` accepts an optional second argument, `{ consistentRead }`. `get` is strongly consistent by default, so pass `{ consistentRead: false }` where a stale value is acceptable.

- 6d3077e: **Breaking: `KVStore` takes over the data model of `DistributedTable`, and the `@aws-blocks/bb-distributed-table` package is removed.**

  To upgrade:

  1. Replace a `DistributedTable` with `new KVStore(scope, id, { schema, key, indexes, ttl })`, which keeps the table in place.
  2. Change `put(item)` to `put({ pk: item.pk, sk: item.sk }, item)` and `putBatch([item])` to `putBatch([{ key, value: item }])`.
  3. Change `for await (const item of table.query(o))` to `for await (const { value: item } of store.query(o))`.
  4. Change `DistributedTableErrors` to `KVStoreErrors`.
  5. On an existing `KVStore`, drop `ttl: true`, replace `removalPolicy`/`deletionProtection` with `protection`, and replace `ifValueEquals` on an object value with `ifFieldEquals`.
  6. For an existing `KVStore` table, destroy the stack and deploy again in a sandbox, or follow the README section "Upgrade from release 0.4.0 or earlier" for data you must keep.

  A deployed `KVStore` table cannot stay in place because the stored item format changed, and the mock converts local data the first time it loads it.

### Patch Changes

- a5a5dd3: `KVStore` rejects more malformed input with `KVStoreErrors.InvalidQuery`, the same way locally and on AWS. That covers a `query()` `order` other than `'asc'` or `'desc'`, and an `indexes` option given as an array.

- 703238f: **Breaking: the scaffolded backend folder is `cdk-blocks/`, not `aws-blocks/`.**

  To upgrade:

  1. Rename the `aws-blocks/` directory to `cdk-blocks/`.
  2. Change the `"workspaces"` entry that names it.
  3. Change the `"name"` in its `cdk-blocks/package.json` to `cdk-blocks`.
  4. Change every `from 'aws-blocks'` import to import `cdk-blocks`.
  5. Rename an `aws-blocks/migrations` directory or set an explicit migrations path, because `DEFAULT_MIGRATIONS_ROOT` is now `./cdk-blocks/migrations`.

  The reserved URL namespace, such as `/aws-blocks/api` and `/aws-blocks/auth/*`, keeps its path, so deployed routes and OAuth callback URLs keep working.

- 99638ca: The `KVStore` README states that the whole key, the partition field plus the sort field, is the identity of an item. It also says how to make a field unique in the whole store and list grouped items from an index.
- a5f39c3: The docs describe the status 409 of a failed `KVStore` condition, the local data files of `KVStore` and `AppSetting`, and how a `RawRoute` fills `params` under `npm run dev`.
- d01c34c: The docs state that a conditional KVStore `put` or `delete` is atomic for its item, with no transaction across items. They also cover what `withAuth` detects, the test helpers in `aws-cdk-blocks/utils`, and the dev server's error responses in `TROUBLESHOOTING.md`.
- d01c34c: The README and `DESIGN.md` state that a KVStore index query returns whole items. They also state that DynamoDB rejects a `put` whose indexed field holds `null` with a `ValidationException`, while the local mock accepts the write.
- 5f55dac: Docs and editor hover text point at `Auth` instead of the removed `AuthBasic`, `AuthCognito`, and `AuthOIDC`. The `aws-cdk-blocks` README adds a "Choosing a sign-in method" table.
- d1a473f: The `encryption` docstring states that the dedicated KMS key of a `'disposable'` table is scheduled for deletion with the table. Each public `KVStore` method has an `@example`, and the `LegacyKVStore` docs say what the class has.
- 92798e1: `KVStore` rejects calls that DynamoDB rejects, the same way locally and on AWS, with `KVStoreErrors.InvalidQuery` or `KVStoreErrors.ValidationFailed`. Code that matched DynamoDB's `ValidationException` should match the `KVStoreErrors` names instead.
- 92798e1: The local `KVStore` stores and returns copies of items, so changing an object after `put()` no longer changes what the next read returns. Values that DynamoDB can't store, such as an empty `Set`, a `Date`, or `NaN`, fail locally as they do on AWS.
- 836af43: Adds `LegacyKVStore`, a deprecated class that keeps the table of a `KVStore` from release 0.4.0 or earlier usable while you move its data to a new `KVStore`. The README section "Upgrade from release 0.4.0 or earlier" has the steps.
- 58817b0: The IAM roles AWS Blocks creates scope every service-principal trust to the stack's account with `aws:SourceAccount` and `aws:SourceArn`. Synth warns about a role your app creates without them, and "Service-principal trust" in the `@aws-cdk-blocks/core` README shows how to resolve it.

## 0.4.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.

### Patch Changes

- 943d405: The `cdk` entry of `@aws-blocks/bb-kv-store` exports `ScanOptions`, so backend code that imports it type-checks.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 92c4b20: The README "Runtime only" note states that a data method called during CDK synth throws `<Class>.<method>() cannot be called during CDK synth`.
- 0d4ede3: `bb-kv-store` and `bb-distributed-table` share one internal helper in `@aws-blocks/core` for point-in-time-recovery and encryption resolution. The synth output is unchanged.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.3.1

### Patch Changes

- 92fa27b: Internal refactor that creates named errors through `@aws-blocks/core`'s `blocksError`. No behavior change.
- 023f02c: An internal refactor routes the remaining per-package errors through core's `blocksError`. Two realtime timeout rejections that were unbranded are now wire-safe.
- 32a4b73: `AuthOIDC` is reported as the parent block of its session store, and `core` adds the `computeScopeFullId` and `buildingBlockParent` exports. In local and other non-Lambda runs the session cookie name changes, for example to `oidc_my-app-auth`, so existing sessions there are signed out once.

## 0.3.0

### Minor Changes

- 20be3f0: `KVStore` honors `defaults.pointInTimeRecovery` and defaults to the `aws/dynamodb` KMS key instead of the AWS-owned key, so the next deploy updates tables in place and adds charges. Remove `removalPolicy`, `deletionProtection`, and `ttl` from `fromExisting()` calls, or `cdk synth --strict` fails.

### Patch Changes

- 5454763: On AWS, `delete(key, { ifValueEquals: undefined })` no longer fails with a marshalling error, and `delete()` applies both `ifExists` and `ifValueEquals` when both are set. Both cases match the mock.
- 757d4a9: `@aws-blocks/core` forwards the `x-blocks-user-agent` header that native clients send into the AWS SDK user agent, and exports the `installClientUserAgent` SDK middleware. Kotlin callers are attributed first, and Swift and Dart follow.
- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.

## 0.2.0

### Minor Changes

- 81609a8: `KVStore.put` accepts `ifNotExists` and `ifValueEquals` together. The write succeeds when the key is absent or its current value matches.
- 21443ba: Optimistic-concurrency and conditional-write conflicts reach clients as JSON-RPC error code 409 instead of 500. Code that matches conflicts by name with `isBlocksError` is unaffected, but code that branched on `error.status === 500` now sees `409`.

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- 6496713: Replaces `registerVpcEndpoint` with `registerVpcGatewayEndpoint` and `registerVpcInterfaceEndpoint`, and reduces `BlocksVpcOptions` to `{ network, subnets?, provisionEndpoints? }`.
- 6496713: A Building Block passes its VPC requirements to the `BuildingBlockScope` constructor, and Blocks creates one shared VPC when a block declares `requiresVpc: true` and you bring none. `Database` accepts an optional `subnets` placement for its Aurora cluster.

## 0.1.8

Dependency updates only.

## 0.1.7

### Patch Changes

- 309a236: Data and auth blocks grant permissions to the shared Blocks execution role instead of the handler function. The effective runtime permissions are identical.

## 0.1.6

### Patch Changes

- 7b4c62d: **Breaking: `BlocksStack.create` and `BlocksBackend.create` require a `defaults` field.** Pass `defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production`, which replaces the `RemovalPolicies`/`SandboxDisableDeletionProtection` mixin. A per-block option still wins over `defaults`. The experimental `hardening` prop is removed with its `resolve*` helpers.

## 0.1.5

### Patch Changes

- b83aaba: Adds opt-in TTL to `KVStore` with the `ttl` construct option and `put(key, value, { ttlSeconds })` or `{ expiresAt }`. `AuthCognito` uses it for session records, so your next `cdk deploy` enables TTL on the existing sessions table, and only sessions written after the upgrade expire.

## 0.1.4

### Patch Changes

- 683bf49: The `test` script finds tests with the `dist/*.test.js` glob, so the user-agent suite runs in CI.

## 0.1.3

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.

## 0.1.2

### Patch Changes

- 18880ff: Minor test improvements

## 0.1.1

### Patch Changes

- 270c049: Ports documentation from the internal staging repo.
- c0558f3: Minor improvements

## 0.1.0

Initial version
