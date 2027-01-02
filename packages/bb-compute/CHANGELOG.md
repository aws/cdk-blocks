# @aws-cdk-blocks/bb-compute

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

- ee0fcee: Use an application handler and backend in the Compute synthesis tests instead of bundling the infrastructure construct itself as the application. Runtime behavior is unchanged.
- 6c51a13: The default container image moves from Debian 12 to Debian 13: `node:24-slim` becomes `node:24-trixie-slim` (Node 24.23.0), still ECR Public's mirror of the Docker official image and still pinned by its multi-arch index digest. Debian 13 is the current stable release, and this image carries `pam` and `zlib` security fixes that the Debian 12 image was still missing. A container compute on the default image picks it up on the next deploy, with no code change: it still runs as the `node` user (uid/gid 1000), boots from `/home/node/app` and starts in `/home/node`. What changes is the system underneath: glibc goes from 2.36 to 2.41 and the Debian system libraries move to their Debian 13 versions, so re-test a native addon or binary that was built against Debian 12 libraries, and `/home/node` is now readable only by the `node` user (mode 700, was 755). A custom `image` is unaffected. To stay on Debian 12, set `image` to a `node:24-bookworm-slim` reference pinned by digest; like any custom image, it runs as its own default user (root) and boots from `/app`.
- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- ae00f24: The test helper that checks every IAM role carries `defaults.permissionsBoundary` and is listed in the IAM report now has one definition in `@aws-cdk-blocks/core` instead of a copy in five packages' tests. Behaviour is unchanged.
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
  - @aws-cdk-blocks/bb-container-compute@1.0.1
  - @aws-cdk-blocks/bb-lambda-compute@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.1 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0 and 1.0.0-rc.1.

### Changes since `@aws-blocks/bb-compute` 0.x

- The package is now `@aws-cdk-blocks/bb-compute`. Install it in place of `@aws-blocks/bb-compute`, and change the import specifiers.

### Since 1.0.0-rc.1

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.1

### Patch Changes

- 0b422ee: The docs state that `scaling.strategy` takes signal objects such as `{ on: 'cpu', targetPercent }`, not names. The README holds the options, defaults, and scaling rules of every compute type.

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

- d01c34c: Adds API Extractor reports, `API.md`, for `@aws-cdk-blocks/hosting`, `@aws-cdk-blocks/pipeline`, and `@aws-cdk-blocks/bb-compute`. The block docs folder of `aws-cdk-blocks` ships them next to each package's README.
- 550ed68: The docs state what API namespace placement guarantees. Without `defaults.strictNamespacePlacement`, the bare `POST /cdk-blocks/api` endpoint still runs any namespace on the default compute.

- 1de6ea4: **Breaking: the framework's reserved URL prefix is now `/cdk-blocks/`, and the old `/aws-blocks/` prefix stays served as an alias.**

  To upgrade:

  1. If an external identity provider only allows the `/aws-blocks/auth/callback` redirect URI, register `/cdk-blocks/auth/callback` or set `redirects.callbackPath: '/aws-blocks/auth/callback'`.
  2. If a custom front door or an explicit `apiPaths` routes `/aws-blocks/*` by hand, also route `/cdk-blocks/*` or use `cf.apiBehaviors(origins.api)`.
  3. If the app is at the CloudFront cache-behavior quota, 25 by default, free a behavior or raise the quota, because the built-in front door adds one for `/aws-blocks/*`.

  A sandbox `stubIdp()` issuer moves to `/cdk-blocks/auth/idp/<id>`, so its users get a new `userId`.

- f133ff8: On the `apiFrontDoor: 'cloudfront'` tier, CloudFront routes a `container` API namespace straight to the container's load balancer, so a call can run up to 60 seconds instead of ~29. Those calls skip the gateway's throttling and access logs, and synth warns when the distribution has no web ACL.
- 9ebf67a: An `ApiNamespace` can run on a `container` compute, and clients call it as before. A container that serves API namespaces needs a running task, so `scaling.minInstances: 0` fails synth, and `runContainer()` takes the backend module as `runContainer({ backend })`.
- 76fd75c: The container compute's default image, `public.ecr.aws/docker/library/node:24-slim`, is pinned by digest, so every task start pulls the same image. A custom `image` is still used exactly as written.
- 3ae8592: A deploy no longer resets the task count of an autoscaled container `Compute` to `minInstances`. A job that is running when its task is stopped gets up to 120 seconds to finish, up from 25 seconds.
- e5822ed: A container compute on the default image runs as the image's unprivileged `node` user instead of root, boots from `/home/node/app`, and starts in `/home/node`. Write scratch files under `/tmp`, or set `image` explicitly to the stock Node image if your app needs root.
- 3ae8592: A container `Compute` with `scaling: { minInstances: 0 }` starts a task when a job is waiting. Scaling to zero requires at least one `AsyncJob` or `CronJob` on the compute and the default or `queue-depth` scaling strategy, otherwise synth fails.
- 44c7377: Adds `defaults.strictNamespacePlacement`, which is `false` in both presets. Set `strictNamespacePlacement: true` so each compute serves only the namespaces placed on it, and a call to a namespace placed elsewhere gets a `-32601` "method not found" error.
- c607deb: Behind a Blocks CloudFront front door, a Lambda handler's `ctx.request.url` is the URL the client called, not the gateway's `execute-api` URL. `getRequestBaseUrl()` is unchanged, and each CloudFront door adds one CloudFront Function to the account.
- 8a5726c: Test-only change that checks `defaults.permissionsBoundary` coverage for Auth, Compute, ContainerCompute, CronJob, and Dashboard. No runtime or synth behavior changes.

## 0.2.0

### Minor Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- ce5dfa9: Adds the `Compute` Building Block, `new Compute(scope, id, { type, ...options })`, where the type is `serverless` or `container`. `AsyncJob({ compute })` runs a job on a container on AWS Fargate, and Blocks provisions one shared VPC per backend for containers.

### Patch Changes

- 0765f84: Adds an optional fourth argument `{ compute }` to `ApiNamespace` that runs the namespace's methods on a `Compute` instead of the app's default compute. Only `serverless` computes can serve API namespaces, and the gateway still caps API calls at about 29 seconds.
- ce5dfa9: Container compute deploys without a local Docker daemon. The task runs a stock public Node image, `public.ecr.aws/docker/library/node:24-slim` by default, so the base image moves from Node 22 to Node 24. An `image` you set is used as is and must provide a Node 24 runtime.
- 8565ef7: Adds a `compute` option to `Scope`, which places everything created under it on one `Compute`, and to `CronJob`, serverless only. A `CronJob` or `AsyncJob` whose compute belongs to a different backend fails synth with an error naming the compute.
- c0f6a83: Include the Apache-2.0 `LICENSE` file in the published package.
