# @aws-cdk-blocks/bb-lambda-compute

## 1.0.1

### Patch Changes

- bdac75d: An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

  If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.

  The X-Ray change comes from `@aws-cdk-blocks/bb-tracer`. `aws-cdk-blocks` 1.x accepts newer versions of it, so an app that stays on an earlier `aws-cdk-blocks` also gets the change when its lockfile is refreshed.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- bfadca1: The dev server now answers a JSON-RPC call with a 413 `PayloadTooLarge` when its request would exceed Lambda's 6 MB invoke payload limit on a serverless compute, the default (a container namespace keeps the 10 MiB limit), where it used to accept bodies up to 10 MiB that the deployed API Gateway never delivers to the function.
- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 4a999ab: Internal helpers that were only used inside their own file are no longer exported from that file. Nothing reachable through a package entry point changed.
- Updated dependencies [62eb34e]
- Updated dependencies [ba17e13]
- Updated dependencies [1e88d52]
- Updated dependencies [42eaaa7]
- Updated dependencies [8f4d84d]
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

## 1.0.0

The first stable release. The changes since 1.0.0-rc.1 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0 and 1.0.0-rc.1.

### Changes since `@aws-blocks/bb-lambda-compute` 0.x

- The package is now `@aws-cdk-blocks/bb-lambda-compute`. Install it in place of `@aws-blocks/bb-lambda-compute`, and change the import specifiers.

### Since 1.0.0-rc.1

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.1

### Patch Changes

- 0b422ee: The options, defaults, and scaling rules are documented in the `bb-compute` README.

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

- 1de6ea4: **Breaking: the framework's reserved URL prefix is now `/cdk-blocks/`, and the old `/aws-blocks/` prefix stays served as an alias.**

  To upgrade:

  1. If an external identity provider only allows the `/aws-blocks/auth/callback` redirect URI, register `/cdk-blocks/auth/callback` or set `redirects.callbackPath: '/aws-blocks/auth/callback'`.
  2. If a custom front door or an explicit `apiPaths` routes `/aws-blocks/*` by hand, also route `/cdk-blocks/*` or use `cf.apiBehaviors(origins.api)`.
  3. If the app is at the CloudFront cache-behavior quota, 25 by default, free a behavior or raise the quota, because the built-in front door adds one for `/aws-blocks/*`.

  A sandbox `stubIdp()` issuer moves to `/cdk-blocks/auth/idp/<id>`, so its users get a new `userId`.

- afad513: Plain origins in `defaults.allowedOrigins`, such as `https://app.example.com`, match exactly, and regex entries must escape `.`. Glob-style entries such as `https://*.example.com` are rejected and fail `cdk synth`, so use `https://[a-z0-9-]+\\.example\\.com` for subdomains.
- d8a86ee: The `LambdaCompute` README and design doc describe how the compute reaches an app, its options, and its VPC, CORS, tracing, and dashboard behavior.

## 0.7.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- ce5dfa9: Adds the `Compute` Building Block, `new Compute(scope, id, { type, ...options })`, where the type is `serverless` or `container`. `AsyncJob({ compute })` runs a job on a container on AWS Fargate, and Blocks provisions one shared VPC per backend for containers.

### Patch Changes

- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- db15b5e: The API Gateway integration timeout is written to the template as an explicit `TimeoutInMillis: 29000`, with no runtime change. Hosting monitoring warns at synth when an alarm topic has no subscriber.
- 63b154f: The `@aws-blocks/core` README has a new "Shared API gateway" section, and the `bb-lambda-compute` design notes describe the multi-compute routing.
- 33e8d73: The `Metadata.AWSToolsMetrics.AWSBlocks` template entry now also lists the Building Blocks used by the app (`bb=`) and a count of custom blocks (`custom=`).

## 0.6.0

### Minor Changes

- e9241b5: `BlocksStack` and `BlocksBackend` build one shared REST API for the stack, and `gateway` and `apiUrl` are available only once `create()` resolves. `LambdaCompute` no longer exposes `apiGateway` or `apiUrl`, so read the stack's `gateway` and `apiUrl` instead.

### Patch Changes

- e682ba7: `LambdaCompute` reports `bbName`/`bbVersion` to `Scope`, so the default compute appears in telemetry like every other Building Block.

- 66f4be2: **Breaking: `BlocksStack.handler`, `BlocksBackend.handler`, and `Scope.handler` are removed.**

  To upgrade:

  1. Replace `blocksStack.handler.addEnvironment('KEY', value)` with `registerConfig(blocksStack, 'KEY', value)`.
  2. Replace `resource.grantRead(blocksStack.handler)` with `resource.grantRead(blocksStack.executionRole)`.
  3. Replace `blocksStack.handler.addToRolePolicy(statement)` with `blocksStack.executionRole.addToPrincipalPolicy(statement)`.
  4. In a custom Building Block, replace `this.handler` with `this.executionRole` or `registerConfig(this, …)`.
  5. Replace `handler.addEnvironment('CORS_ALLOWED_ORIGINS', …)` with `defaults: { ...BlocksPresets.production, allowedOrigins: [...] }`.

  A real environment variable of the same name wins over a `registerConfig` entry, where the last `addEnvironment` call won before.

## 0.5.1

Dependency updates only.

## 0.5.0

### Minor Changes

- d7312f9: **Breaking: logging, tracing, and the dashboard are driven by each compute, and `Logger` drops its `retention` option and the `LOG_LEVEL` environment variable.**

  To upgrade:

  1. Replace the `retention` option of `LoggingOptions` with the `logRetention` prop on `LambdaCompute`, which falls back to `defaults.logRetention`.
  2. Set the log level with the `level` option of each `Logger`, which defaults to `'info'`, instead of the `LOG_LEVEL` environment variable.
  3. Remove uses of the `LoggerBBRef` and `TracerBBRef` dashboard types.

  Creating any `Tracer` in the app enables X-Ray on every compute, and `DashboardOptions` gains the `logs` and `traces` display toggles.

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- 6496713: Replaces `VpcRequirements.runtimeSubnet` with `requiresEgress?: boolean`. The SSM interface endpoint is provisioned only when a Building Block needs it, and the S3 gateway endpoint is always provisioned.

## 0.4.0

### Minor Changes

- 4a830a6: AsyncJob, CronJob, and Realtime attach their resources to a compute resolved at synth, and fail synth with an `UnsupportedCompute` error on anything but a Lambda compute. `@aws-blocks/core` exports `blocksError(name, message)` and `sanitizeConfigKey(id)`.

### Patch Changes

- c45eb92: **Breaking: `BlocksDefaults` gains three required fields, `logRetention`, `throttling`, and `accessLogging`, and the presets now throttle the API stages and replace the shared handler Lambda log group.**

  To upgrade:

  1. Add the three fields to any hand-written literal `BlocksDefaults` object, which is not needed when you spread a `BlocksPresets` preset.
  2. If your app serves above 1000 rps / 2000 burst in production, raise the limit with `defaults: { ...BlocksPresets.production, throttling: { rateLimit, burstLimit } }`.
  3. Delete the old `/aws/lambda/<fn>` log group manually if you want its history gone.

  Sandbox is capped at 200 rps / 400 burst, and Blocks-managed log groups keep events for `ONE_WEEK` in sandbox and `ONE_YEAR` in production.

## 0.3.0

### Minor Changes

- f00adb0: `LambdaCompute` defaults the function to `arm64` instead of `x86_64`, so the next deploy updates the handler function's architecture in place. There is no per-app override yet, so check any x86-only native dependency that your backend bundles.

### Patch Changes

- f00adb0: **Breaking: the Lambda function and API Gateway move under the default compute, so a redeploy replaces them and the API URL changes.**

  To upgrade:

  1. Before you upgrade, confirm that anything wired to the current API Gateway URL, such as an Amplify Gen2 frontend, can absorb a URL change.
  2. If you call `BlocksStack.create()` or `BlocksBackend.create()` from `@aws-blocks/core` directly, import `BlocksStack` from `@aws-blocks/blocks/cdk` instead, or pass a `defaultComputeFactory` on the props.

  Apps built on `@aws-blocks/blocks` need no code change, and the new `Scope.compute` getter resolves the compute a block runs on.

- f00adb0: **Breaking: `BlocksDefaults` has a new required field, `allowedOrigins`, the CORS origin patterns the compute's API accepts.** Add it to any hand-written `BlocksDefaults` literal. The `sandbox` preset allows localhost and `production` allows none, so an object built from `BlocksPresets.sandbox` or `BlocksPresets.production` needs no change.

## 0.2.1

### Patch Changes

- 448a47c: `@aws-blocks/bb-lambda-compute` gains package metadata and a `prebuild` version script, and depends on `@aws-blocks/core` `^0.2.0` instead of `*`. `@aws-blocks/blocks` depends on `@aws-blocks/bb-lambda-compute` `^0.2.0` instead of `*`.

## 0.2.0

### Minor Changes

- 5262062: `LambdaCompute` moves into a new package, `@aws-blocks/bb-lambda-compute`. The package is CDK-only and its sole export is internal, so customers cannot instantiate a compute yet.
