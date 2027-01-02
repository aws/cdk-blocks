# @aws-cdk-blocks/bb-secret

## 1.0.1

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

- 2fa0863: Locally, an `AppSetting` or `Secret` now throws a `MockDataFileError` naming `.cdk-blocks/local/data/settings.json` or `secret-versions.json` when that file is not a valid JSON object, and a dashboard settings edit is refused, leaving the file unchanged where it used to be read as empty and rewritten with only the key being written, and `@aws-cdk-blocks/core/bb-utils` exports the shared `readMockJsonObject()` and `writeMockFileAtomic()` helpers.
- 598864b: Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.
- f11f0a6: A framework-generated key in Secrets Manager (such as the `Auth` session secret) now grants the execution role `kms:Decrypt` through Secrets Manager when the secret has a customer-managed key, so reads no longer fail with `AccessDeniedException`.
- 81190fd: The local mock now seeds a `generate: true` secret the way Secrets Manager does: 32 characters from its default set of letters, digits and punctuation, with at least one of each. It used to seed a URL-safe base64 string, so code that put the value into a URL, header or connection string without encoding it worked locally and failed on AWS.
- 8ebe82f: Preserve literal string values validated by a schema in the local Secret mock, including versioned reads, while retaining legacy JSON-object decoding.
- 1cd3cc2: `Secret.put()` now rejects an empty, non-string or over-65,536-byte value with `SecretErrors.ValidationFailed` and `Secret.get()` returns `null` for a version id Secrets Manager cannot accept, both locally and on AWS, and `AppSetting.put('')` on a `secret: true` setting, which used to succeed and leave every later `get()` failing, now throws `AppSettingErrors.ValidationFailed` on write.
- c9e97b8: A local `Secret.put()` or dashboard settings save now writes only the edited entry of `settings.json`, so other entries such as `-0`, `1e400` or integers above 2^53 keep their text, using the new `setJsonObjectEntry` helper in `@aws-cdk-blocks/core/bb-utils`.
- Updated dependencies [62eb34e]
- Updated dependencies [ba17e13]
- Updated dependencies [1e88d52]
- Updated dependencies [42eaaa7]
- Updated dependencies [74a0338]
- Updated dependencies [b502826]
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
  - @aws-cdk-blocks/bb-app-setting@1.0.1
  - @aws-cdk-blocks/bb-logger@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.2 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/bb-secret` 0.x

- The package is now `@aws-cdk-blocks/bb-secret`. Install it in place of `@aws-blocks/bb-secret`, and change the import specifiers.
- d354055: Adds an internal `@aws-cdk-blocks/bb-secret/internal` entry point for the generated keys of other blocks.

### Since 1.0.0-rc.2

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The docs state that a deployed `Secret` with no registered secret ARN also throws `SecretErrors.NotSupported`. `put()` clears the cache of the calling instance only, and other instances see the new value when their cache entry expires.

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

- d354055: Adds an internal `@aws-cdk-blocks/bb-secret/internal` entry point that AWS Blocks' own Building Blocks use to create their generated keys. Synth warns with `@aws-cdk-blocks/bb-secret:SsmSecretsStoreOutsideSandbox` when `'ssm'` is used on a stack that looks like production.

### Patch Changes

- 5f55dac: `Auth` takes a block-level `store` and one `providers` map, keyed by provider id and tagged with its `type`. The default `store: 'cognito'` keeps users in a Cognito user pool, and `store: 'builtin'` has no user pool, so your backend verifies each provider itself.
- 5f55dac: A provider's `clientSecret` and Sign in with Apple's `privateKey` accept a string-valued `Secret` as well as an `AppSetting` created with `secret: true`. Create the `Secret` with `generate: true`, then after the first deploy set the real value with `npm run secret` and deploy again.

- 1de6ea4: **Breaking: the framework's reserved URL prefix is now `/cdk-blocks/`, and the old `/aws-blocks/` prefix stays served as an alias.**

  To upgrade:

  1. If an external identity provider only allows the `/aws-blocks/auth/callback` redirect URI, register `/cdk-blocks/auth/callback` or set `redirects.callbackPath: '/aws-blocks/auth/callback'`.
  2. If a custom front door or an explicit `apiPaths` routes `/aws-blocks/*` by hand, also route `/cdk-blocks/*` or use `cf.apiBehaviors(origins.api)`.
  3. If the app is at the CloudFront cache-behavior quota, 25 by default, free a behavior or raise the quota, because the built-in front door adds one for `/aws-blocks/*`.

  A sandbox `stubIdp()` issuer moves to `/cdk-blocks/auth/idp/<id>`, so its users get a new `userId`.

- 0ff1e1f: The AppSetting and Secret docs describe the installed version. The Secret docs no longer promise managed rotation, which `Secret` does not expose.
- 6d3077e: Docstrings, READMEs, and design notes that pointed at `DistributedTable` describe `KVStore` with a `schema` and a `key`.
- da7eb93: After `put()` resolves, the next `get()` on that `Secret` instance returns the new value on AWS. Before, a `get()` in flight during the `put()` could cache the old value until the cache entry expired.
- 3259d83: The `Secret` README has a complete example of a key the app generates and rotates itself, with a `CronJob` that rotates it through `put()`. The Local development section explains that the mock re-reads `.bb-data/settings.json` on every `get()`.
- 70ea280: `Secret` schema-validation errors no longer include the secret value. `get()` and `put()` throw `SecretErrors.ValidationFailed` with a fixed message, and the original issues stay on the error's non-enumerable `cause` for server-side logging.

## 0.3.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- 3d83cb6: **Breaking: a `Secret` is read-only at runtime by default, so it has no `put()` method and the execution role is not granted `PutSecretValue`.** Pass `allowRuntimeWrite: true` to each secret that your app writes at runtime.

### Patch Changes

- 943d405: The `cdk` entry of `@aws-blocks/bb-secret` exports `WritableSecret` and `SecretConstructor`, so backend code that imports them type-checks.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 27c35e5: The docs state that `Secret` reads pick up rotated values after `cacheTtlSeconds`, not only on cold start, and that `EmailClient` validates recipient and size limits on AWS too. Other fixes cover the `useChat` anchor, `Pipeline` connection ARN examples, and the `KnowledgeBase` mock's chunking.
- ea57feb: Corrects three JSDoc comments. The `EmailErrors` example passes `send()` a single message object, `Secret` examples that call `put()` pass `allowRuntimeWrite: true`, and an omitted `FileBucket` `removalPolicy` inherits the stack's `BlocksDefaults.removalPolicy`.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.2.0

### Minor Changes

- ec7eebe: Adds the `Secret` Building Block, `@aws-blocks/bb-secret`, which stores one application secret in AWS Secrets Manager with `get()`, `put()`, `listVersions()`, and `Secret.fromExisting(arn)`. A new secret is empty, so `get()` returns `null` until a value is set, unless you pass `generate: true`.
