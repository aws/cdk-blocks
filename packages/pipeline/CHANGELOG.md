# @aws-cdk-blocks/pipeline

## 1.0.1

### Patch Changes

- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- 8e2da51: `npm run deploy` and `npm run destroy` now handle an app whose `Hosting` adds a second stack in us-east-1 for the CloudFront 5xx alarm (an app outside us-east-1 whose stack has a resolved `env`).

  - **Destroy.** `npm run destroy` deletes the production stack and the CloudFront monitoring stack Hosting added for it, from the assembly it checked, and nothing else. Before, it passed no stack to `cdk destroy`, which refuses an app with two stacks. It stops before deleting when another stack depends on the production stack, and lists the stacks the production stack depended on, which it never deletes. A destroy that stopped halfway can be run again.
  - **Destroy retry.** When a production destroy fails and retries, it no longer empties every S3 bucket of the app's stacks. It empties only a bucket that CloudFormation could not delete in that attempt because it still holds objects, so a bucket the stack retains keeps its data. Both destroy commands make their own AWS calls with the credentials CDK uses (access keys before `AWS_PROFILE`), only in the account those credentials were verified for, and name that account as the expected bucket owner.
  - **Deploy.** `npm run deploy` synthesizes first, checks that CDK is bootstrapped in every Region the app's stacks deploy to, then deploys that assembly. A missing bootstrap in us-east-1 now stops the deploy before anything is created, with the `cdk bootstrap` command to run.
  - **Two commands in one checkout.** Each deploy and destroy synthesizes into its own directory under `.cdk-blocks-sandbox/` and reads its own outputs file, then copies the assembly to `cdk.out` (or `output` in `cdk.json`) and replaces `outputs.production.json` after a successful deploy. `deploy`, `destroy`, `sandbox`, `sandbox:deploy` and `sandbox:preview` hold a lock (`.cdk-blocks-sandbox/synth.pid`) while they generate the client and synthesize; a second command started meanwhile stops at once and names the first.
  - **Hosting.** The us-east-1 monitoring stack no longer raises aws-cdk-lib's `@aws-cdk/core:crossStackReferencesDefaultStrong` warning: it sets the cross-stack reference strength to `strong`, the default, unless the app chose one.
  - **Pipeline.** Inside a pipeline, an app file that passes `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION` to its stack gets the stage's account and Region, not those of the pipeline's own synth.

  With `BLOCKS_LOG_LEVEL` unset, `verbose` or `debug`, a deploy prints the CDK CLI's synth lines and each construct warning twice (once for the synth, once for the deploy). A `build` command in `cdk.json` still runs once.

- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 598864b: Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.
- Updated dependencies [df8b3c0]
- Updated dependencies [42eaaa7]
- Updated dependencies [cdac5f3]
- Updated dependencies [ecc30c6]
- Updated dependencies [0f0c781]
- Updated dependencies [d3d658b]
- Updated dependencies [8fc2801]
- Updated dependencies [0efb3e2]
- Updated dependencies [e51858a]
- Updated dependencies [bfadca1]
- Updated dependencies [e810a67]
- Updated dependencies [1701d64]
- Updated dependencies [338b6e6]
- Updated dependencies [896cdab]
- Updated dependencies [420fadd]
- Updated dependencies [532439a]
- Updated dependencies [5b79256]
- Updated dependencies [2cd21a5]
- Updated dependencies [f94ed7f]
- Updated dependencies [03fb5c4]
- Updated dependencies [e9aaf13]
- Updated dependencies [98a8ec7]
- Updated dependencies [62eb34e]
- Updated dependencies [753ea44]
- Updated dependencies [67336fc]
- Updated dependencies [17a2765]
- Updated dependencies [25b234a]
- Updated dependencies [0553cf2]
- Updated dependencies [18304d2]
- Updated dependencies [cf5a25d]
- Updated dependencies [bc155b0]
- Updated dependencies [6e37214]
- Updated dependencies [47f10fb]
- Updated dependencies [d0c8db5]
- Updated dependencies [ae0f715]
- Updated dependencies [7ba29e0]
- Updated dependencies [8fb715a]
- Updated dependencies [782e346]
- Updated dependencies [dc0957f]
- Updated dependencies [937473c]
- Updated dependencies [dc0b734]
- Updated dependencies [285d5bd]
- Updated dependencies [faac6ba]
- Updated dependencies [da5f1e2]
- Updated dependencies [2e5d5e1]
- Updated dependencies [af8ba8e]
- Updated dependencies [b9e25f0]
- Updated dependencies [70c6255]
- Updated dependencies [844b04b]
- Updated dependencies [bf4b9f3]
- Updated dependencies [42c3725]
- Updated dependencies [4bb556b]
- Updated dependencies [fb9bc31]
- Updated dependencies [3d41fcd]
- Updated dependencies [d9deb3e]
- Updated dependencies [8cf0ec8]
- Updated dependencies [e18fc25]
- Updated dependencies [8e2da51]
- Updated dependencies [3fce2ab]
- Updated dependencies [181fdbb]
- Updated dependencies [ad0d6e9]
- Updated dependencies [8cf1255]
- Updated dependencies [30298fe]
- Updated dependencies [598864b]
- Updated dependencies [162c766]
- Updated dependencies [f9a6e94]
- Updated dependencies [98c16a1]
- Updated dependencies [d56734c]
- Updated dependencies [dcbc505]
- Updated dependencies [fe668e7]
- Updated dependencies [4a999ab]
  - @aws-cdk-blocks/hosting@1.1.0

## 1.0.0

The first stable release. The changes since 1.0.0-rc.1 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0 and 1.0.0-rc.1.

### Changes since `@aws-blocks/pipeline` 0.x

- The package is now `@aws-cdk-blocks/pipeline`. Install it in place of `@aws-blocks/pipeline`, and change the import specifiers.

### Since 1.0.0-rc.1

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.1

### Patch Changes

- 8fbbeca: The hosting docs cover front-door compatibility, hosting options, and synth errors, and the package ships the custom front-door guide. The pipeline quick start uses `Pipeline.create()` and documents the pipeline options and their defaults.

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
- d01c34c: A new test checks the code samples of every doc shipped in `docs/` against the packages. The bb-auth README's frontend sample matches with `isBlocksError(e, 'NotAuthenticatedException')` from `aws-cdk-blocks/client` instead of importing `AuthErrors` from `aws-cdk-blocks`.

## 0.2.4

### Patch Changes

- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 27c35e5: The docs state that `Secret` reads pick up rotated values after `cacheTtlSeconds`, not only on cold start, and that `EmailClient` validates recipient and size limits on AWS too. Other fixes cover the `useChat` anchor, `Pipeline` connection ARN examples, and the `KnowledgeBase` mock's chunking.

## 0.2.3

Dependency updates only.

## 0.2.2

### Patch Changes

- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.

## 0.2.1

### Patch Changes

- 4b74c7f: Adds `encodeManagedValue`, `decodeManagedValue`, `managedValueReplacer`, and `managedValueReviver` to `@aws-blocks/hosting`, so `secret()` and `config()` markers survive a JSON round-trip. `PipelineProps` takes an optional `postStage` hook that returns each stage's post-deploy steps.
- 5960fa4: Pipeline rejects an invalid stage name such as `qa_east` at synth, with a suggested valid name such as `qa-east`. A stage name must match `/^[A-Za-z][A-Za-z0-9-]*$/`.

## 0.2.0

### Minor Changes

- 9d4ccea: Adds `secret('KEY')` and `config('KEY')` to hosting and pipeline, which keep values in AWS Secrets Manager and SSM Parameter Store for `getSecret('KEY')` and `getConfig('KEY')` to read at runtime. Set values with `npm run secret` and `npm run config`, and run `npm run typegen` for typed keys.

### Patch Changes

- 947a1bd: `Pipeline.create()` no longer fails with "stage '<name>' contains no stacks" when the app resolves a different `aws-cdk-lib` copy than `@aws-blocks/pipeline`.

## 0.1.1

### Patch Changes

- e98bab4: Moves the `Pipeline` construct into the `@aws-blocks/pipeline` package and adds `partialBuildSpec` for CodeBuild runtime control. The CDK entrypoint of `@aws-blocks/core` re-exports `Pipeline`, `DeployStage`, and the pipeline configuration types.
