# aws-cdk-blocks

<!-- doc-snippet: skip-file — release notes show the API of past releases, including the removed AuthBasic and AuthOIDC blocks -->

## 1.1.0

### Minor Changes

- 2cc74da: feat(bb-agent): the chat clients tell the current turn from earlier ones by its id

  The turns of a conversation share a Realtime channel and a message history, and nothing on a chunk or a message said which turn wrote it. A late chunk of the previous turn could be shown as the new turn's answer, and its `done` ended the new turn's stream. After a reconnect, `createChat` and `useChat` compared texts to decide whether the turn had finished, and could adopt an earlier turn's answer or wait 11 minutes for a turn that had failed.

  - `stream()` returns the turn's `dispatchId`, also in the serialized result: `{ channelId, channel: null, dispatchId }`.
  - Every chunk, and every message a turn saves, carries `dispatchId` and `resumedInterruptIds`, the interrupts its `resume()` answered (empty for a turn of `stream()`). `getConversation()` returns both. They are absent on `approval` messages and on messages saved before this version.
  - `createChat` and `useChat` drop chunks of another turn before they can change anything, and after a reconnect go by the turn's own messages.

  To use it, return the `channelId` and `dispatchId` of `agent.stream()` from your backend method, and return that method's result from the `sendMessage` callback of `realtimeTransport` (or of `useChat`'s `api`):

  ```ts
  sendMessage: (channelId, message, conversationId) =>
    api.agentStream(message, conversationId ?? undefined, channelId),
  ```

  `sendMessage` and `resume` of `realtimeTransport` may now return anything (`Promise<unknown>`). An app that returns nothing keeps working as before. If your `getConversation` maps the messages, keep `dispatchId` and `resumedInterruptIds`.

  A custom `ChatTransport` can return `dispatchId` from `run()` and apply the new optional `turn` option of `subscribe()` (`TurnChunkFilter`). One that does neither keeps working.

  The canned model provider now gives every tool call a unique id, so an interrupt id does not repeat in a conversation after the dev server restarts.

- c7da235: `Auth` can open a session for an identity your own backend code verified: a native Sign in with Apple identity token, a magic link, a wallet signature. Declare a `type: 'verified'` provider on a `store: 'builtin'` block and call `auth.signInVerified(providerId, { subject, claims?, groups? }, context)` once your check has passed. The session cookie, the session record, `validateUser`, `onSignIn` and the audit records are those of any other sign-in.

  - The block verifies nothing here: it trusts the identity you pass.
  - The user's `userId` is `verified:<providerId>:<subject>`, so it can never equal another provider's. The provider id must not contain `:`.
  - The session lasts `session.ttlSeconds` from sign-in. Nothing extends it. Removing the provider from `providers` does not end its sessions: they are refused while it is gone and work again when it is restored. To end every session signed in before a given time (for example after a flaw in your verification), set `sessionsValidFrom` on the provider.
  - `iss`, `sub` and `auth_time` in the claims you pass are ignored: the block sets them.
  - A `type: 'verified'` provider has no sign-in route and no `signIn:<id>` action, and `getSignInUrl()` does not accept its id. `signInVerified()` is a compile error on a block without such a provider.

- 8d9b5e7: `emit` and `emitBatch` now write every data point to its own EMF key without overwriting dimensions or the `_aws` envelope.

  - A metric name equal to one of its dimension keys, or a metric name or dimension key of `_aws`, now throws `MetricsErrors.InvalidMetricName` or `MetricsErrors.InvalidDimensions`. Previously the metric value replaced the dimension value or the EMF metadata, so the metric was not published.
  - A metric name repeated in one `emitBatch` call is written to a separate EMF document, so every value is recorded. Previously only the last value was kept. Metrics that hit this record more data points after upgrading, so their `Sum` and `SampleCount` statistics go up.
  - Dimension sets are grouped by an unambiguous key, so `{ a: '1&b=2' }` and `{ a: '1', b: '2' }` are no longer reported under the same dimensions.
  - Metrics with different timestamps in one batch are written with their own timestamps instead of the first metric's.
  - A value that is not a finite number (`NaN`, `Infinity`) or a timestamp that is not a valid `Date` is now left out of the document with a warning through the `logger` option, and the rest of the batch is still written. Previously it was written as `null`, and an invalid timestamp made CloudWatch skip the whole document. Nothing is thrown, so a ratio that is `NaN` at zero traffic does not fail the request.
  - `MetricUnit` now lists all 27 units CloudWatch accepts, including `Count/Second`, `Bytes/Second` and `Terabytes`. A unit outside that list throws the new `MetricsErrors.InvalidUnit`. Previously it was passed through unchecked.
  - A metric named `__proto__` now gets its own value key instead of being written without a value.

- 2937f64: `emit` and `emitBatch` now check metric names, dimension keys and dimension values against the Embedded Metric Format rules, so a metric that CloudWatch would not publish is caught instead of written. Previously it was written, and CloudWatch dropped the metric without an error.

  - A metric name longer than 255 characters, made only of whitespace, or with characters outside printable ASCII throws `MetricsErrors.InvalidMetricName`. The limit was 1024.
  - A dimension key longer than 250 characters, made only of whitespace, with characters outside printable ASCII, or starting with `:` throws `MetricsErrors.InvalidDimensions`. The limit was 1024.
  - A dimension value made only of whitespace or with characters outside printable ASCII does not throw, because dimension values are usually runtime data: that data point is not written and a warning is logged, like a `NaN` value. The rest of an `emitBatch` call is still written. A `defaultDimensions` value comes from code or config, so a whitespace-only or non-ASCII one throws `MetricsErrors.InvalidDimensions` from the `Metrics` constructor instead.
  - A namespace longer than 255 characters throws `MetricsErrors.InvalidNamespace`. The limit was 256.

- bdac75d: An app's Lambda now bundles and loads only the Building Blocks it uses: each block declares `sideEffects` in its `package.json`, so an app without a `Tracer` no longer loads the X-Ray SDK or pays for its async hook on every request.

  If your code uses the X-Ray SDK's context without importing `aws-xray-sdk-core`, for example through `process.namespaces.AWSXRay`, import the package or add a `Tracer`. Otherwise that code stops recording segments, possibly without an error. Code that imports `aws-xray-sdk-core` itself needs no change.

  The X-Ray change comes from `@aws-cdk-blocks/bb-tracer`. `aws-cdk-blocks` 1.x accepts newer versions of it, so an app that stays on an earlier `aws-cdk-blocks` also gets the change when its lockfile is refreshed.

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

- d0c8db5: `Hosting` and `create-blocks-app` now detect an app that depends on `nitro` (Nitro 3, which current TanStack Start apps use) as `framework: 'nitro'`. Before, it was taken for a single-page app, and synth failed because `dist/` or `index.html` was missing. An app that also declares `next`, `astro` or `@sveltejs/kit` keeps that framework. An app that deploys a static site stays `spa`: one that sets `buildOutputDir` or `customAdapter`, or that has a `dist/index.html` after `buildCommand` has run. In that last case a new synth warning, `@aws-cdk-blocks/core:NitroAppDeployedAsStaticSite`, says that `dist/` is deployed as a static site and that `framework: 'nitro'` deploys the server; `cdk synth --strict` fails on it until the app sets `framework`. When an app without `framework` and `buildCommand` has both `.output/server` and `dist/index.html`, synth fails with `AmbiguousBuildOutputError` and asks for `framework`. When a Nitro or TanStack Start app has no static build where `Hosting` looks for one, the error now says how to deploy its server: add the Nitro plugin if it is missing, set `framework: 'nitro'`, and remove `buildCommand` and `buildOutputDir`. When a Nitro build has no server, the error says how to deploy a static site. An app that declares only `nitro`, has a `dist/` without an `index.html` and has its site in `build/`, `out/` or `public/` now needs `buildOutputDir`.

  The Nitro adapter no longer adds its S3 cache plugin to an app that uses Nitro 3 without Nuxt. The plugin imports `#imports`, which Nitro 3 doesn't have, so an app with `serverDir: './server'` failed to build or its server failed to start. In such an app each server instance keeps what `swr` and `cache` route rules cache in its own memory, unless the app sets Nitro's `cache.driver: 'kv'` with a shared storage, and the build prints a warning naming those routes. Nuxt apps, and Nitro 2 (`nitropack`) apps that don't also declare `nitro`, keep the S3 cache. An app without Nuxt that declares both counts as Nitro 3: if it builds with `nitropack`, it loses the S3 cache until you remove `nitro` from its `package.json`, and the build prints a warning.

  For an app that builds with Nitro 3 and without Nuxt, the front door doesn't apply its `headers`, `cors`, `redirect` and `proxy` rules. An app with a `baseURL` has to set `basePath` on `Hosting`, and synth warns with `@aws-cdk-blocks/core:NitroBaseUrlWithoutBasePath` when it doesn't.

- bd16eaa: Add `stableEndpointIds` to the VPC options (`defaults.vpc`). When it is `true`, the logical ids of the Blocks-provisioned VPC endpoints come from each service's short name (`VpcGws3`, `VpcIflogs`, ...). They then change only when the set of endpoints changes. By default the ids come from the service's full name, which embeds CDK token sequence numbers, so an unrelated change or an upgrade can shift them, and CloudFormation then replaces the endpoints.

  The option defaults to `false`, and existing apps synthesize the same endpoint logical ids as before. It is recommended for new apps. Leave it off for a stack that already has Blocks-provisioned endpoints: turning it on replaces those endpoints once, and that update fails and rolls back, because the new S3 gateway endpoint conflicts with the old one's route and the new CloudWatch Logs interface endpoint conflicts with the old one's private DNS. To adopt it on an existing stack, first deploy with `provisionEndpoints: false`, then deploy with the option on. Compute in the VPC can't reach those services between the two deploys. See `VPC.md`.

### Patch Changes

- 62eb34e: `blocks:apigateway:access-logging-disabled` is now an info, not a warning. It reports that a deployment with a durable removal policy has API Gateway access logging off, which is the default of `BlocksPresets.production`, so every app that kept the preset got a warning and failed `cdk synth --strict`. `cdk synth` and `cdk deploy` still print it. To hide it, call `Annotations.of(stack).acknowledgeInfo('blocks:apigateway:access-logging-disabled')` on the stack or backend that `create()` returns; an `acknowledgeWarning` call for this id no longer hides it. The default and the synthesized template are unchanged.
- 2cc74da: A Realtime stream cancelled before its subscription handle arrives now detaches that handle and rejects `established` with `AbortError` instead of reporting a successful attach. Repeated unsubscribe calls detach at most once. `createChat` does not submit a turn whose stream was abandoned while waiting for attachment.
- 2cc74da: fix(bb-agent): the chat clients drop what they were doing for a conversation the user has left

  `createChat` and `useChat` do several requests in a row to send a message or to load a conversation. Opening another conversation or destroying the chat between two of them did not stop the rest, so a late answer was applied to whatever was open by then:

  - Opening conversation A and then B, with A's responses arriving last, showed A's messages in B and offered A's pending approval. Approving it sent the resume to B.
  - Calling `chat.newConversation()` while a message was being sent left `loading` set, so the next `sendMessage()` resolved `false` and that message was dropped. The conversation the abandoned turn created became the current one, and the turn was still submitted with its subscription already closed.
  - After `destroy()`, a turn or a load that was starting could still open a subscription that nothing closed, submit the turn, and fire callbacks.
  - A resume sent from `onInterrupt` lost its `loading` state when the paused turn finished closing.

  `loadConversation()`, `newConversation()` and `destroy()` now end the turn and the load in flight at once, also when they are called from a callback. The turn's `loading` is cleared, a turn that was not submitted yet is not submitted, subscriptions are closed even if they are not confirmed yet, and the pending `sendMessage()` and `loadConversation()` promises resolve. A turn the backend had already accepted is not cancelled. A load that is still the current one rejects on a failed request, as before.

  Loading the conversation that is already open keeps a turn that is running in it, with its messages in view, also when the turn ends while its history is read. If the history shows that the turn has ended or waits for approval, `loading` clears: before, a `useChat` reload could miss the turn's last chunk and never accept another message. A message sent while a conversation is loading is no longer removed when its history arrives. `useChat` no longer calls `onLoadingChange(false)` when `loading` was already `false`.

- a6e4851: fix(bb-agent): `complete()` settles when the turn finished before it subscribed

  `complete()` subscribed to the turn's Realtime channel only when it was called, after `stream()` had already dispatched the turn. A `done`, `error` or `interrupt` chunk published before that subscription reached the server was dropped, and `complete()` waited forever. On AWS a fast turn on the AgentCore Runtime could finish first, so an API method awaiting `complete()` timed out with a 504 and a background job could hang. Locally, any `await` between `stream()` and `complete()` caused the same hang.

  Each turn now records its final chunk before publishing it, as a small object under `bb-agent.turn-outcomes/` in the agent's session bucket. `complete()` reads that record, at once and then every 250 ms to 5 seconds, as well as listening on the channel. So it no longer has to be called before the turn ends, and it also settles when its subscription misses the chunk: a subscription that `publish()` couldn't see yet, a refused one, or a socket API Gateway closed (after 10 idle minutes, or 2 hours). If recording fails, `complete()` falls back to the live chunk.

  On AWS a new lifecycle rule expires these objects after a day, which is how long `complete()` can find a finished turn. The bucket is versioned, so S3 keeps an expired object as a noncurrent version until the bucket's noncurrent-version retention removes it (90 days by default). This applies to every turn, including turns of an `inferenceOnly` agent that pass no `conversationId`, which stored nothing before. Locally the objects stay in `.cdk-blocks/local/data`.

  - Once a turn ended with `done` or an error, calling `complete()` again returns the same result. After an `InterruptError`, calling it again waits for the turn that resumes this one, as the headless approval loop in the README expects.
  - `done`, `error` and `interrupt` chunks now carry an optional `dispatchId` naming the `stream()` or `resume()` call they end. `complete()` uses it so the paused turn's interrupt, arriving late, can't settle the wait for the resumed turn. Chunks are still routed by `type`. During a deploy, a runtime still on the previous version publishes chunks without the field, and `complete()` accepts those as before.
  - A subscription that can't be opened no longer leaves `complete()` waiting forever: the record delivers the outcome.
  - A turn that pauses saves its interrupt to the conversation history before publishing it, so a `resume()` sent as soon as `complete()` rejects no longer writes its approvals ahead of the interrupt they answer.
  - `complete()` still has no timeout, because a turn can run for hours. Inside an API method, bound the wait yourself: API Gateway ends a request after about 29 seconds.

  On AWS every turn makes one extra S3 PUT before its final chunk, whether or not `complete()` is called. A `complete()` call adds S3 GETs while it waits: 10 in the first 29 seconds, then 12 a minute.

- 4134d59: `Agent.getConversation()` now throws `AgentErrors.InvalidUsage` for a `limit` that isn't an integer, where `1.5` used to return 2 messages and `NaN` or `Infinity` returned the whole history.
- c2c7531: On AWS, `agent.stream()` and `agent.resume()` now send a turn to the AgentCore Runtime again only when the request was throttled. Before, the AWS SDK also sent it again after a lost connection, a timeout or a 5xx answer, which could run the turn twice. They now throw `AgentErrors.StreamFailed` in those cases, and also when the runtime does not acknowledge the turn within 150 seconds, where they had no limit of their own. The error says that the outcome is unknown. The limit covers the wait for the runtime's answer to the request, not the time the AWS SDK needs to get credentials.

  `RetryableConflictException`, which the SDK used to retry, now reaches the caller at once.

- 833ccff: Corrects the `ModelConfig.guardrail` docs: a Bedrock guardrail evaluates prompts and model responses, not tool results. To guard a tool that returns content you don't control, set `untrustedOutput: true` on it.
- 8c36cae: `Agent.getConversation()` now returns messages written in the same millisecond in the order they were written. Message ids come from a monotonic ULID generator, so a turn's tool call no longer comes back before the user message that caused it.
- da78db0: An agent with a single Bedrock model no longer asks Bedrock whether the model exists before every turn. The running agent process remembers that the check passed, so later turns of a warm conversation start sooner and a throttled check no longer fails them. A failed check is never remembered, and a turn that fails makes the next one check again. If Bedrock reports that the model no longer exists on a turn that skipped the check, the agent runs the check then, so the turn fails with the same error as before: `AgentErrors.ModelUnavailable` if the check fails, `AgentErrors.StreamFailed` if it still passes. A list of fallback models and `openai-api` models are still checked before every turn.
- 3189cc7: An `inferenceOnly` agent with `sessionScope: 'shared'` uses the `conversationId` itself as the session id. `stream()` now throws `AgentErrors.InvalidUsage`, before dispatching the turn, when that id isn't 1 to 256 characters of lowercase letters, digits, `-` and `_`, the same way in local development and on AWS. Before, an id over 256 characters failed differently in each place: locally the turn ended with `StreamFailed: Internal error`, and on AWS `stream()` rejected with a raw AgentCore `ValidationException`. The deployed agent also hashes any session id over 256 characters, as it already did for ids under 33, so it never sends AgentCore an id outside the 33 to 256 characters it accepts.
- 3064c36: A changed `systemPrompt` now reaches existing conversations. Restoring a conversation's session also restored the system prompt of its first turn, so after a deploy an open conversation kept running on the old prompt while its tools updated. The configured prompt now applies on every new turn. A turn paused on an approval finishes on the prompt it started with, and the next turn gets the new one. On the turn a conversation's prompt changes, reasoning blocks from earlier turns are left out of the request, because models that keep earlier thinking can reject reasoning produced under a different prompt.

  Tools with `untrustedOutput` now use one nonce per conversation instead of one per turn. The system prompt and the delimiter around tool output always name the same nonce, and the prompt stays the same across turns, so the prompt cache keeps hitting. Agents without a session, such as `inferenceOnly` calls without a `conversationId`, still get a new nonce on every turn.

- a255cab: The conversation history now keeps the token usage of an `Agent` turn that did not finish. The `assistant` row of a turn stopped by `maxLlmCalls` or `maxToolIterations`, or of a turn that failed, carries `metadata.usage` for the model calls that completed.
- ba17e13: `ApiError` now stores and sends a status that is neither an integer from 200 to 599 nor a reserved JSON-RPC code (such as `100`, `600` or `404.5`) as `500`, in local dev and on AWS, and a RawRoute answers a reserved code with HTTP `500`, so the client's `e.status` and a RawRoute's response status are always final HTTP status codes.
- 1e88d52: `ApiNamespace` now type-checks a handler that returns a class instance, such as `new ApiNamespace(scope, 'calc', () => new Calculator())`, which the runtime already dispatched.
- 42eaaa7: The API Gateway CloudWatch Logs role that `defaults.accessLogging` and Hosting's `serverOrigin.accessLogging` create (`BlocksApiGatewayCloudWatchRole`) is now retained when the stack is deleted or access logging is turned off, and so is its `AWS::ApiGateway::Account`. The region's API Gateway account setting is not reset when that resource is deleted, so it used to name a deleted role, and every other API in the region stopped logging until someone fixed the setting by hand. The setting now keeps naming a role that exists. Each destroyed stack leaves one IAM role behind; delete it once no region's `aws apigateway get-account` names it. On an existing stack the update changes only the deletion policy: no resource is replaced and no logical id changes. CloudFormation applies the deployed template's deletion policy, so deploy an existing stack once with access logging still on before you destroy it or turn logging off. `RemovalPolicies.of(stack).destroy()` sets the role back to delete. The retained role keeps `defaults.permissionsBoundary`, and IAM doesn't delete a policy that is still a role's boundary: with access logging on, use a boundary policy owned outside the app, or retain the one the app creates. The report after a failed first deploy no longer lists the role and the `AWS::ApiGateway::Account` among the resources to consider deleting.
- 74a0338: `AppSetting.put()` now throws `AppSettingErrors.ValidationFailed` for a value with no JSON representation (`undefined`, a function, a symbol, a bigint or a circular object) instead of a raw `TypeError` or SSM `ValidationException`, or, locally on a secret setting, silently storing nothing.
- b502826: Save the validated JSON form of AppSetting values in local development so the saved value matches what the AWS runtime sends to Parameter Store.
- cdac5f3: Astro apps whose `redirects:` table uses route parameters now deploy on every front door. A source that ends in a rest parameter (`'/blog/[...slug]': '/posts/[...slug]'`) becomes a wildcard redirect at the front door, with the matched tail spliced into the destination; every other redirect with a route parameter is left to Astro's router. Before, the parameters reached the ALB and API Gateway doors unchanged and the deploy failed.
- ecc30c6: Astro server builds now route the files copied from `public/` (such as `robots.txt`, favicons and downloads) to the assets bucket, like Nuxt and SvelteKit builds already do. Every front door serves them as static files instead of sending them to the Astro server, so the stacked door's CloudFront edge caches them and they skip the ALB router's 1 MB response limit. A `public/` folder is routed as a whole only when no page can render under it: no same-named page or folder in `src/pages`, no route an integration injects under it, and no top-level dynamic page. Otherwise it stays with the server. When the stacked door's edge is over its behavior budget, single-file static routes now give way before static prefixes, so hashed bundles such as `/_astro/*` keep their S3 behavior.
- 2fdfac1: `AsyncJob.submit()` and `submitBatch()` now check `delaySeconds` before queueing anything. A value that is not an integer from 0 to 900 throws `AsyncJobErrors.ValidationFailed`, which keeps its name across the RPC boundary. Before, the local mock ran a negative delay immediately and accepted delays above 900 seconds, while on AWS the SQS rejection reached the client as an unnamed 500 error, or from `submitBatch()` as `BatchSubmitFailed`.
- 8dbfa78: Remove an unused `AsyncJobState` type import from the `AsyncJob` mock entry source (`src/index.mock.ts`). The compiled output and the exported types are unchanged; `AsyncJobState` is still re-exported.
- 4d0a639: `AsyncJob.submit()` and `submitBatch()` now throw `AsyncJobErrors.ValidationFailed`, in local dev and on AWS, for a payload that cannot be encoded as JSON (`undefined`, a function, a symbol, a bigint anywhere in the value, or a circular reference) instead of a raw `TypeError` that reached the client as an unnamed 500 error, and the local mock now passes the handler the payload's JSON form, as AWS does, rather than the submitted object.
- 6ddecd9: Reuse validated JSON payloads when enqueuing local AsyncJob batches so a second serialization cannot fail after some jobs have already been queued.
- 722180b: `AsyncJob.submit()` and `submitBatch()` now validate serialized payloads against the Unicode characters SQS accepts and throw `AsyncJobErrors.ValidationFailed` for unsupported characters in local development and on AWS.
- e83b4a6: `Auth` can export Cognito's user-activity log to a stack-owned log group with `featurePlan: 'plus'` and the new `activityLog` option.
- 9973910: `auth.admin.deleteUserSoftwareToken(username)` removes a user's authenticator app (TOTP), as Cognito's `AdminDeleteSoftwareToken` does, so an administrator can help a user who lost the device that generates their codes. Their next sign-in no longer asks for a TOTP code, and they can enrol a new authenticator; with `mfa: { mode: 'required' }` and no other factor, that sign-in walks them through TOTP setup again. It is idempotent: a user with no authenticator app succeeds without a change. An unknown user fails with `UserNotFoundException`, and a username Cognito refuses with `InvalidParameterException`, locally and on AWS. Other MFA factors and the user's sessions are left as they are. The method is a `lifecycle` admin action, and that action's IAM grant now includes `cognito-idp:AdminDeleteSoftwareToken` on the user pool.
- 0ed658e: A `type: 'oidc'` provider of a `store: 'builtin'` block takes a new option, `keepSessionWithoutRefreshToken`. Some providers issue no refresh token to a web client, Google among them unless the sign-in asks for `access_type=offline`. Such a session ends when the provider's access or ID token expires, about an hour after sign-in, although its cookie lasts `session.ttlSeconds`. With `keepSessionWithoutRefreshToken: true`, a sign-in from that provider that got no refresh token lasts `session.ttlSeconds` from sign-in instead, like its cookie and its row in the session store. The block never tries a refresh for it, so neither use nor `getAuthSession({ forceRefresh: true })` extends it or ends it early.

  The trade-off: nothing checks the user with the provider again before the session ends, so a user disabled or removed at the provider stays signed in for up to `session.ttlSeconds`. The provider's tokens keep their own expiry. Turning the option off, removing the provider from `providers`, or changing its `issuer` ends the sessions it kept once their provider token has expired. The option is off by default. It is not accepted on `github()`, `customOauth2()` or `stubIdp()` entries, or on a default-store block's `type: 'oidc'` entry.

  **Some sessions get shorter without the option.** This affects a `store: 'builtin'` `type: 'oidc'` provider that issued no refresh token, whose access token is opaque (not a JWT) and outlives its ID token. Such a session now ends when the ID token expires; before, it ran until the access token's `expires_in`. With an ID token that lasts 10 hours and an opaque access token that lasts 24, for example, users are signed out after 10 hours instead of 24, including those already signed in when you upgrade. To keep these sessions longer, request a refresh token (many providers issue one for the `offline_access` scope: `scopes: ['openid', 'email', 'profile', 'offline_access']`), or turn on `keepSessionWithoutRefreshToken`.

- a192583: `Auth` (`store: 'builtin'`): a directly federated provider can now hand its own tokens to `onSignIn`. Set `exposeProviderTokens: true` on a `type: 'oidc'` entry (or spread it onto a `github()`, `customOauth2()` or `stubIdp()` entry), and `onSignIn` receives that sign-in's `refreshToken` and `accessToken`, with their expiry times when the provider states them, as `providerTokens` in a new third argument. An app that offers Sign in with Apple can keep the refresh token, encrypted, and revoke it at Apple when the user deletes their account, as App Store Review Guideline 5.1.1(v) requires; the README shows how. The option is off by default, and an `onSignIn` that takes only `(user, context)` works unchanged. This option sends the tokens to no client, logs none of them and writes none to an audit record (separately, with `allowBearerAuth: true`, `/exchange` still returns the provider's access and refresh tokens to the native client that signed in, as before, unless it sends `tokens: false`), and `providerTokens` is not enumerable, so serializing or logging the argument leaves them out. A default-store block refuses the option: Cognito does not pass the provider's tokens on.
- e5c661f: The local user pool now refuses a password in the format Cognito refuses: one that begins or ends with whitespace, or contains a line break. `signUp`, `confirmResetPassword`, `updatePassword` (the old and the new password), `auth.admin.setUserPassword` and the `temporaryPassword` of `auth.admin.createUser` answer `InvalidParameterException` (status 400) for such a password under `npm run dev` and in tests, the same answer Cognito gives on AWS. Before, the local user pool stored the password, so a sign-up that worked locally failed after deploy. Other whitespace inside a password is still allowed.
- e103a68: The local user pool now refuses usernames and passwords that Cognito refuses (an empty username, one over 128 characters or containing whitespace or control characters, and a password over 256 characters) with `InvalidParameterException` before storing anything.
- 62eb34e: `Auth` reports `@aws-cdk-blocks/bb-auth:RemovalPolicyUnset` only when the user pool would be deleted outside a sandbox: `removalPolicy` is unset, the stack default is `RemovalPolicy.DESTROY`, and the deployment is not a sandbox. Before, every `Auth` without `removalPolicy` got the warning on every synth, including under `BlocksPresets.production`, which retains the pool, and in a sandbox, where the pool is meant to be deleted.
- b5cc142: Removed an unused internal method of the `Auth` session store that replaced a session without checking that it was unchanged. Nothing called it, so behaviour is unchanged.
- 8f4d84d: `npm run sandbox` and `npm run deploy` now print `aws signup --profile <name>` for a user with no AWS credentials, when the installed AWS CLI has that command (version 2.41.0 or later). `aws signup` opens the AWS sign-up page, saves credentials for the new project to the profile, and sets the profile Region to the Region of that project. With an earlier AWS CLI, or none, the commands print the sign-up page as before. The line also appears in the warning that the commands print when no Region is set and no credentials are configured, which is the state of a new machine; before, that warning had no sign-up guidance. The commands only print the command and never run it. Profiles that already have credentials (`aws login`, IAM Identity Center, access keys, `credential_process`) get the same guidance as before, and the destroy commands are unchanged. The `AGENTS.md` of new apps tells agents to ask the user before they run `aws signup`.
- 22cad05: Long agent conversations now lose their oldest messages from the model's context, in batches. After a turn that leaves more than 1.5 times `conversation.windowSize` messages (60 with the default of 40), the agent keeps the last `windowSize` for later turns. A conversation that is already longer is sent in full once more and then trimmed.

  The stored history does not change: `getConversation()` still returns every message. The exception is an `inferenceOnly` agent that reuses a `conversationId`: it has no message table, so its session is the only copy and trimmed messages are lost. Raise `windowSize` to keep more, or use `strategy: 'summarizing'`, which acts only when the model's context overflows.

  Before, the result depended on the installed `@strands-agents/sdk`. Up to 1.28 the window had no effect and every turn sent the whole conversation. From 1.29 the history was trimmed on every turn, so Bedrock's prompt cache never matched the messages of a long conversation. Trimming in batches lets the turns in between reuse the cache. When the cache has expired between turns, or with `cacheConfig: false`, a long conversation costs more than with a trim on every turn; set a smaller `windowSize` to send less.

- d7e40f3: Bedrock models now accept `guardLatestUserMessage` and `streamProcessingMode` in `ModelConfig.guardrail`. Omit both options to keep the existing behavior.
- a2ddda2: `cdk synth` no longer fails with `Could not resolve "@modelcontextprotocol/client"` while esbuild bundles the backend of an app installed without automatic peer installation, such as pnpm with `autoInstallPeers: false` or npm with `legacy-peer-deps`. `@strands-agents/sdk` requires `@modelcontextprotocol/client` as a peer dependency and `@aws-cdk-blocks/bb-agent` did not declare it, so those installs left it out. The bundle failed in apps with no `Agent` too, because esbuild resolves the agent's Strands import in every backend that imports `aws-cdk-blocks`, and an `Agent` failed on its first turn in local dev. `@aws-cdk-blocks/bb-agent` now depends on `@modelcontextprotocol/client` `^2.3.1`.
- 1603858: Bedrock prompt caching is now on by default: Strands adds cache points for the models it knows take them, including every `BedrockModels` preset. Set `cacheConfig: false` on the model to send no cache points. For an application inference profile backed by a cache-capable Anthropic model, set `cacheConfig: { strategy: 'anthropic' }` to skip model detection. Updates `@strands-agents/sdk` to 1.28.0.
- 5ae853c: The compile-time type test of `Auth` (`src/types-test.ts`) now gives the same result in an incremental build as in a full one. Three of its negative cases were reported on a different line when TypeScript checked the package's files in a different order, so `tsc --build` failed after an edit to an unrelated file and kept failing until a forced rebuild. Behaviour and the public types are unchanged.
- 0f0c781: Preserve unit-test reports by letting AsyncJob and CronJob tests exit naturally and capturing secret and config CLI messages in tests. Runtime behavior is unchanged.
- 794e9af: Avoid loading the same package twice under the same condition in the export parity tests. The tests still check export names, browser error constants, and browser bundles separately.
- 848b6f4: Carry legacy local data over even when `.cdk-blocks/local/` is not writable, by staging copies beside the data instead of failing.
- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- cd1234e: One request for `/.blocks-sandbox/config.json` that never answered no longer blocks every later API call of the page until it is reloaded. The browser client now asks a second time after 5 seconds, next to the first request, and uses the answer that comes first. When nothing answers for 65 seconds, the waiting calls reject with `AWS CDK Blocks API URL not loaded` instead of waiting forever, and the next call asks again. A page whose config answers within 5 seconds sends one request, as before.
- 5290e0a: The client response middleware of `Realtime` and `FileBucket` now keeps every own JSON key of an API response, including `__proto__`, as an ordinary data property, and every object it returns has `Object.prototype` as its prototype. Channel and file descriptors still hydrate into live client handles. Apps need no changes.
- e114168: Record completed local data migrations for long block IDs and shared filenames so deleted data is not restored on the next run.
- 1ae308a: `installCookieJar()` from `aws-cdk-blocks/utils` no longer replaces a `Cookie` header the caller set. A request with its own `Cookie` header (in `init.headers` or on a `Request`) is sent with that header unchanged, and a `Request` passed without `init` keeps its other headers when the jar adds its cookies.
- bc97b17: `cdk synth` now fails, naming both construct paths, when two resources in a backend get the same table, queue, schedule, bucket, secret, parameter, log group or Lambda function name, such as two blocks under scope paths `'a-b' > 'x'` and `'a' > 'b' > 'x'`, instead of synthesizing a stack that CloudFormation rejects at deploy.
- 6f3355b: Add `immutablePaths` to `Hosting`: build-output globs whose files carry a content hash, cached for a year with `immutable` on top of the ones the framework adapter names. A Bun or Parcel build writes its hashed bundles at the build root, where they were revalidated on every load because only `assets/*` counted as hashed for an SPA.
- e474b0d: `npm run deploy`, `sandbox` and the other app tasks work in a project that has no `typescript` package, such as a Nuxt or Astro app that AWS CDK Blocks was added to. `@aws-cdk-blocks/core` declares `typescript` (`>=5.0.0 <7`) as a peer dependency, so npm installs it with the app, and loads the TypeScript compiler only to read the API's types when it writes the OpenRPC spec. Without it the spec describes every method as `unknown` and says to install `typescript`; methods tagged `@blocksSkipCodegen` stay in it until then. An app pinned to TypeScript 4.x needs TypeScript 5 or later. Adding AWS CDK Blocks to an existing project also adds `typescript` to its devDependencies when it has none, for package managers that skip peers. A package that core imports and can't find is no longer reported as a version mismatch between `aws-cdk-blocks` and `@aws-cdk-blocks/core`.
- e657fe6: Reject CronJob schedules that EventBridge Scheduler would reject at deploy, in local dev and at synth instead of minutes into `cdk deploy`. A cron expression must set exactly one of day-of-month and day-of-week to `?`, so `cron(0 12 * * MON *)` and `cron(0 0 ? * ? *)` now throw `CronJobErrors.InvalidSchedule`. A day-of-month that no listed month has, such as `cron(0 0 30 2 ? *)`, now throws `CronJobErrors.InvalidSchedule` instead of logging a warning in the local mock. The local mock now throws `CronJobErrors.InvalidTimezone` for `timezone: ''`, as synth already did. A CronJob constructed in the AWS runtime now runs the same schedule and timezone checks as synth, so it rejects the same inputs as the local mock.
- 2c2bfed: Keep a long local rate schedule on its existing deadline if the last timer wakes before the scheduled time.
- 3ebe02d: The local `CronJob` mock no longer runs a cron schedule twice for the same slot when its timer fires slightly early.
- 6938505: Reject cron year restrictions in the local mock with `CronJobErrors.ScheduleNotSupported` instead of silently ignoring them and scheduling jobs in the wrong year. Malformed and out-of-range year restrictions throw `CronJobErrors.InvalidSchedule`, and AWS deployment continues to preserve the original schedule expression.
- 4c96c54: Prevent the local CronJob mock from firing past cron slots when the host's clocks go back, even when the schedule uses UTC.
- e1c5c6f: The CronJob local mock now sets `scheduledTime` to the schedule slot, formatted to whole seconds (for example `2026-03-01T00:10:00Z`), as EventBridge Scheduler does. It used to report the moment the local timer ran, with milliseconds.
- 3c9aa01: Speed up local CronJob startup for sparse cron schedules with a time zone by reusing the formatter during each search for the next occurrence. Scheduled times are unchanged.
- 6a60256: Fix apps with several `Dashboard` blocks: each dashboard's redirect route now redirects to that dashboard, and `dashboard.url` on the AWS runtime is that dashboard's own console URL, built from `AWS_REGION` (else `AWS_DEFAULT_REGION`). Previously both pointed at the last dashboard constructed. The AWS runtime's `dashboardName` now also matches the deployed dashboard name (the `dashboardName` option, else the block's `fullId`).
- 8e7be9a: An `aurora` `DatabaseCluster` can now be created by a stack that has no stack tags, such as one created from the synthesized template with the CloudFormation console or CLI. Before, the cluster's create failed there with `(Service: Rds, Status Code: 500)`: the service does not create an express-configuration cluster whose only tags are CloudFormation's own.

  The cluster now carries the tags applied with `Tags.of()` in the synthesized template, including `blocks:deployment-type` and the `app=<id>` tag that `defaults.appIdentity` stamps on every resource. It keeps its logical id and its other properties, so an existing cluster is updated in place, not replaced.

- d0e4fba: An app with a `Database` now synthesizes on `aws-cdk-lib` 2.257.0 to 2.261.x, which the package's peer range allows. Before, synthesis failed there with `cfn.addResourceDependency is not a function`, because that method exists only from 2.262.0.
- bee8c56: `Database` migration files now run with the numbers in their names compared by value, so `1_create.sql`, `2_add_a.sql` and `10_add_b.sql` run in that order instead of `10_add_b.sql` first, locally and on AWS.
- 4e74182: `Database.transaction()` is now also tested against a real PostgreSQL server with several pooled connections: a statement issued on the block inside the callback runs in that transaction and is rolled back with it. Behaviour is unchanged.
- 20200b8: The tests of how `Database.transaction()` routes statements now run only against a real PostgreSQL server; the ones that asserted recorded engine calls are removed. Behaviour is unchanged.
- 3569ea8: When `npm run deploy` or `npm run sandbox` fails because AWS denied a request, the command now says so, whether an AWS Organizations policy explicitly denied it, and what to check. It reads the CDK output that it keeps at the `normal` and `quiet` log levels, so there is no such guidance with `--verbose` or `--debug`, or for a deploy that the sandbox starts after a file change.

  After a failed deploy, `npm run sandbox` no longer suggests `npm run sandbox:destroy` for a sandbox that existed before that deploy, or that it could not check: it warns that a destroy deletes the sandbox's data.

- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- e013282: The local dev server no longer sends `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials` or the other `Access-Control-Allow-*` headers on a request without an `Origin` header, such as `curl`, a same-origin `GET` or a server-side call. That request gets `Vary: Origin` only, as from the deployed API. A preflight (`OPTIONS`) still lists the allowed methods and headers with or without an `Origin`, and a request with an `Origin` gets the same headers as before.
- bfadca1: The dev server now answers a JSON-RPC call with a 413 `PayloadTooLarge` when its request would exceed Lambda's 6 MB invoke payload limit on a serverless compute, the default (a container namespace keeps the 10 MiB limit), where it used to accept bodies up to 10 MiB that the deployed API Gateway never delivers to the function.
- ed9bda5: The local dev server now tells the browser to call the API at the same-origin `/cdk-blocks/api` for every bind address, not only for `0.0.0.0` or `::`. It used to serve `http://localhost:<port>/cdk-blocks/api` from `/.blocks-sandbox/config.json`, so a page opened at `http://127.0.0.1:<port>` made its API calls to another origin. `.cdk-blocks-sandbox/config.json` on disk and the `BLOCKS_API_URL` the dev server gives the frontend command keep the absolute URL, because Node.js clients and codegen read them and have no page origin.
- c102bac: Show documentation help for `npm run help docs:api`, `npm run help docs:search`, and `npm run docs:search -- --help` without requiring a search term.
- ef305b8: Document when the backend module runs. The README and the scaffolded `AGENTS.md` gain a "What runs when" section: `cdk-blocks/index.ts` is imported at CDK synth, on each Lambda cold start and by the local dev server, so its top-level statements run in all three. It shows a data call and a network call at module scope, which fail synth or run before any request, and the same work done inside an API method or lazily on first use.
- f8de1e6: EmailClient: `send()` and `sendBatch()` now reject a message with no recipients (To, CC and BCC all empty or absent) with `InvalidInputException`, on the local mock and before calling SES on AWS. Previously the mock returned a message ID for `send({ to: [] })` while SES rejects it.
- 23386c6: Removed code nothing uses: a compiled file in `@aws-cdk-blocks/bb-file-bucket` that its exports never pointed to, and a development-only dependency of `@aws-cdk-blocks/bb-agent`. Imports, including `@aws-cdk-blocks/bb-file-bucket/mock-middleware`, work as before.
- e973876: `FileBucket.scan()` in local development now lists keys in UTF-8 byte order, matching a general-purpose S3 bucket.
- cf4e705: FileBucket now rejects object keys and scan prefixes containing unpaired surrogates with `ValidationFailed`. This prevents a local write from changing a different key before `onObjectCreated` fails to encode the filename.
- 1ecd06a: Give new local FileBucket versions UUID-suffixed IDs so re-uploading or restoring after permanent deletion does not reuse saved version references, including across dev-server restarts. Preserve existing numeric version files, metadata, download URLs, and equal-timestamp ordering without a migration or persistent counter. References already reused by an older mock cannot be repaired retroactively. The AWS runtime is unchanged.
- 9227c09: Avoid repeating identical CDK synths in the API front-door tests. The tests still synthesize a standalone stack and an embedded backend for both the CloudFront and API Gateway configurations.
- 901710f: No change in behaviour: tests only. Tests that start a child process with a hand-built environment now turn CLI telemetry off in it, so a first run on a machine that has never run the CLI no longer fails on the first-run notice.
- 338b6e6: Next.js image optimization now works behind the API Gateway front doors. The HTTP and REST doors route `/_next/image`, and the `/_next/image/` that apps with `trailingSlash: true` request, to the image function (under the `basePath`, when the app has one), and the REST door hands that function the event format it reads. Before, neither door had a route for it, so every `next/image` request got a 404.
- 896cdab: The ALB and API Gateway doors' asset proxy now answers byte-range requests: a single `Range` (`bytes=0-9`, `bytes=500-`, `bytes=-500`) is read from S3 as that range and answered with `206 Partial Content` and `Content-Range` (never gzipped), and every file response carries `Accept-Ranges: bytes`. A range longer than the door's response limit allows, including a browser's first media request `bytes=0-`, is shortened to what fits (about 704 KiB on ALB, 4.4 MiB on API Gateway; `maxRangeBytes` in `AssetProxyOptions` overrides it) and the client asks for the rest, so video and audio seeking and resumable downloads of static files of any size work behind these doors, as on the CloudFront door. A range no byte of the file satisfies (past the end, `bytes=-0`) is a `416`. Several ranges, a malformed range, or an `If-Range` that names another version of the file get the whole file (`200`).
- 420fadd: A server-rendered Astro 4, 6 or 7 app without an `adapter` can now build: `Hosting` installs an `@astrojs/node` release that fits the installed Astro, and warns when it is outdated or covered by a security advisory. Synth stops with an update command on Astro versions that only outdated or crashing `@astrojs/node` releases support.
- 5b79256: Next.js on Lambda no longer gzips a response that has no body. A `HEAD` request, or a `1xx`, `204`, `205` or `304` response, requested with `Accept-Encoding: gzip`, was sent with `content-encoding: gzip`, a 20-byte empty gzip body and, for `HEAD`, without its `Content-Length`. It is now sent uncompressed, with its headers as the app set them. The SSR cache guard on Node.js servers now reads the headers of `res.writeHead(status, undefined, headers)` and `res.writeHead(status, null, headers)`, which it skipped before, and no longer makes Node reject a `writeHead` call that passes its headers as an array of `[name, value]` pairs when the guard rewrites `Cache-Control`.
- 2cd21a5: When the first deploy of an app with `Hosting` fails after the build was uploaded and before its CloudFront distribution is ready, the hosting bucket no longer blocks the rollback. Before, such a stack ended in `ROLLBACK_FAILED`, and a later delete in `DELETE_FAILED`, with "The bucket you tried to delete is not empty. You must delete all versions in the bucket." on the hosting bucket. The resource that empties the bucket waited for the bucket policy, which names the distribution, so it did not exist yet and the rollback had nothing to empty the bucket with.

  That resource now gets its permissions from a policy on the auto-delete function's role (`HostingBucketAutoDeleteAccess`: `s3:GetBucketTagging` and `s3:ListBucketVersions` on the bucket, `s3:DeleteObject` and `s3:DeleteObjectVersion` on its objects) and waits for that policy instead of the bucket policy. It needs only the bucket, and every upload waits for it. A deploy that fails while an upload is still running is not fully covered: that upload goes on writing. The CloudFront door gives it time to end, because CloudFormation deletes the upload function and its role (about 20 seconds) before it empties the bucket. An upload that runs much longer than that, or one on another door, can still leave objects behind, and that rollback ends in `ROLLBACK_FAILED` as before.

  The next deploy of an existing stack adds the policy and replaces nothing: the resource that empties the bucket keeps its logical id. With `storage.retainOnDelete: true` nothing changes: the bucket is kept and nothing empties it. A stack already in `ROLLBACK_FAILED` for this reason can only be deleted: empty the bucket, all versions included, then delete the stack.

- f94ed7f: The SSR cache guard now reads `Vary` behind the CloudFront door and the stacked door. CloudFront ignores `Vary`, so a shared-cacheable response that varies on a request header outside the server-route cache key (for example `Vary: Accept-Language` with `Cache-Control: public, s-maxage=60`) was stored once and served to every visitor whatever that header said. Such a response, and any shared-cacheable response with `Vary: *`, is now sent as `Cache-Control: private, no-store`, keeps its `Vary` header for the browser, and the server logs once per header name why. `Accept-Encoding`, the Next.js router headers and, on the CloudFront door, `cacheKeyHeaders` count as keyed, and `Vary: Cookie` is left to the existing cookie rule; add a header to `frontDoor.features.cacheKeyHeaders` to cache one copy per value instead. On the CloudFront door, a Next.js App Router page whose path an intercepting route can match carries `Vary: Next-Url`, so it is no longer edge-cached unless `next-url` is added to `cacheKeyHeaders`.
- 03fb5c4: On the CloudFront door, a `domain` with several names in `domainName` (such as `example.com` and `www.example.com`) and a hosted zone now gets one certificate that covers every name. The certificate covered only the first name, so CloudFront rejected the others and the deploy failed. The certificate of an app with a single domain name doesn't change, nor does a `certificate` you pass yourself. An app that already deploys with several names because the first is a wildcard that covers the others (such as `*.example.com` with `app.example.com`) gets a new certificate on its next deploy. The new certificate is issued before the distribution switches to it, so that deploy can take several minutes longer.
- e9aaf13: `Hosting` behind the CloudFront door no longer waits for a CloudFront invalidation when it uploads the runtime `config.json`, and it switches to a new build only after CloudFront may read the assets bucket and call the app's Web Function, image function and extra compute. If your `customAdapter` returns the same `buildId` on every deploy, an edge can serve the previous `config.json` for up to 60 seconds after a deploy.
- 98a8ec7: Removed internal hosting code that never ran or that nothing read, and corrected comments and docs that did not match the code: `quotas.headerPolicies` has no effect. Behaviour, the public API and the synthesized CloudFormation templates are unchanged.
- 62eb34e: An app that uses `Hosting` with its defaults no longer gets three warnings on every `cdk synth`, `cdk deploy` and `cdk explore`, so `cdk synth --strict` passes on it. No synthesized template changes.

  - `@aws-cdk-blocks/hosting:MonitoringAlarmTopicHasNoSubscribers` (the alarm topic has no subscriber) is now an info. `cdk synth` still prints it until the topic is subscribed. To hide it, call `acknowledgeInfo(id)` on the stack that owns the topic; an existing `acknowledgeWarning(id)` call there keeps working.
  - `@aws-cdk-blocks/hosting:CloudFrontAlarmRegionUnresolved` (a stack without `env` creates the CloudFront 5xx alarm in its own region) is an info when the CDK CLI deploys the stack to us-east-1, where the alarm works; hide that one with `acknowledgeInfo(id)`. For any other region it stays a warning, and now names the region.
  - Hosting sets `minimumProtocolVersion` on the CloudFront distribution only with a custom certificate. CloudFront ignores the setting without one, and aws-cdk-lib 2.264.0 and later warn about it (`@aws-cdk/aws-cloudfront:minimumProtocolVersionWithoutCertificate`).

- 67336fc: Docs: the hosting and core READMEs now describe three behaviours that were undocumented:

  - The `us-east-1` stack that holds Lambda@Edge functions outside `us-east-1` keeps CDK's name, `edge-lambda-stack-<hash>`, unless `defaults.appIdentity` names it `<id>-edge` (or `HostingConstruct`'s `edgeStackId` is set). The READMEs say how to find it and how to delete it after the app stack.
  - On the CloudFront door, a missing static file with no 404 page to map it to answers with S3's `NoSuchKey` XML (`404`, `application/xml`), while the ALB and API Gateway doors' asset proxy answers with the app's 404 page or a plain `Not Found`. The README no longer says the asset proxy answers "like the CloudFront door".
  - A new "Header hygiene" section lists the internal headers Hosting removes and the request-id headers it keeps (`x-amzn-requestid`, `x-amz-apigw-id`, `apigw-requestid`, `lambda-web-request-id`), and shows how to remove the ones CloudFront allows with your own `frontDoor.features.responseHeadersPolicy`.

- 17a2765: Retain a replaced Lambda@Edge function version instead of deleting it. A deploy that changed Next.js middleware or an Edge route waited several minutes on deletes that Lambda refuses while CloudFront still holds the old version's replicas, then warned that resources failed to delete. Replaced versions now stay in place without running. A retained version has no invocation charge, but its code still counts toward the `us-east-1` Lambda code storage quota, and each Next.js build adds one, so prune versions the distribution no longer uses once CloudFront has removed their replicas. Read the live version ARNs from the distribution's cache behaviors (`aws cloudfront get-distribution-config`, `LambdaFunctionAssociations`), not from the highest version number, which after a rolled-back deploy can be one CloudFront doesn't run. List each edge function's versions with `aws lambda list-versions-by-function --region us-east-1 --function-name <function-name>` and delete each unused one with `aws lambda delete-function --region us-east-1 --function-name <function-name> --qualifier <version>`; without `--qualifier` the command deletes the whole function. Lambda rejects the delete while replicas remain. The Hosting README's Next.js section has the full steps.
- 25b234a: Behind every built-in front door, the server now sees the public host, scheme and client address. Hosting rewrites each request from values the door itself sets before the server sees it: `Host` and `x-forwarded-host` name the public host, `X-Forwarded-For` holds only the client's address, and `x-forwarded-proto` is the viewer's scheme, also behind the stacked door, whose edge → router hop may be plain HTTP. Behind the CloudFront and stacked doors the client address comes from a new `x-blocks-viewer-ip` header that the door's viewer-request function sets from the viewer's address (and that never reaches the server); behind API Gateway it is the event's `sourceIp`; behind the ALB, the entry the ALB appended. Nothing a client sends in `X-Forwarded-For` becomes the client address. Nuxt's `useRequestURL()` behind the CloudFront door is the public URL instead of the origin's, and SvelteKit's `getClientAddress()` is the client's address instead of a loopback or link-local one (`ADDRESS_HEADER` and `XFF_DEPTH` are set, on Lambda and on Web Functions; they are dropped where requests aren't rewritten, so a bring-your-own door keeps reading the socket). Astro reads these headers once `security.allowedDomains` names the host; the README's "The host the server sees" lists what each door is trusted for.

  What changes for a server behind a built-in door: `Host` is the public host instead of the origin's; `X-Forwarded-For` is one address instead of the full chain; behind the CloudFront and stacked doors, a Lambda event's `requestContext.identity.sourceIp` / `requestContext.http.sourceIp` is the client's address instead of CloudFront's. If your app reads `Host` to find the origin, or walks the `X-Forwarded-For` chain, check it against these values.

- 0553cf2: Prerendered HTML behind the CloudFront door now answers a repeat request's `If-None-Match` with `304 Not Modified`. HTML files are uploaded with `Cache-Control: max-age=0, must-revalidate` instead of `no-cache, no-store, must-revalidate`, so CloudFront keeps a copy and revalidates it on every request. A deploy's new HTML is still served on the first request after it, because every HTML request resolves to the current build's key. Files listed in `staticAssets.noCachePaths` keep `no-cache, no-store, must-revalidate`. A `304` for an HTML page still moves the skew-protection cookie to the current build. On the ALB and API Gateway doors, HTML gets the same `Cache-Control`, and the asset proxy's `304 Not Modified` now carries the app's header rules, as its `200` does, so a reload keeps a configured header such as `Referrer-Policy`.
- 18304d2: Fix the CloudFront door caching one image format for every viewer. Image optimization requests (Next.js `/_next/image`, the Nuxt and Astro image endpoints) are keyed by the default behavior's cache policy, which left out `Accept`, so the first viewer's format was served to every later one: a client without WebP support got a cached WebP, or a WebP-capable browser got the source PNG. On image routes the edge router now joins the viewer's `Accept` fields into one value, sends it to the image optimizer as its only `Accept` field, and writes a SHA-256 digest of it into an `x-blocks-image-accept` header that the SSR cache policy keys on when the app has an image optimizer. The optimizer negotiates on exactly the value the cache key covers, so a viewer that rejects a format (`image/webp;q=0`) never gets it from the cache, and a long `Accept` is not forwarded twice. The router keeps `Accept` on image routes even when `cacheKeyHeaders` lists it, and the IPX image function (Nuxt) reads every `Accept` field of an API Gateway event, not only the last. `Accept` stays out of the page cache key. With an image optimizer, `x-blocks-image-accept` is reserved and synth rejects it in `cacheKeyHeaders`; without one, the router leaves that header alone. The header takes a free cache-key header slot; an app whose `cacheKeyHeaders` already uses all five keeps its cache key and gets a `@aws-cdk-blocks/hosting:ImageAcceptNotInCacheKey` synth warning.
- cf5a25d: `Hosting`: the first deploy of an app with compute behind CloudFront is less likely to fail with `not authorized to perform: cloudfront:CreateInvalidation`. The IAM policy for the deploy-time invalidation was created only at the end of the deploy, seconds before it was needed. It is now created early, while the rest of the stack deploys. Existing stacks need no change.
- 47f10fb: The Nitro adapter (Nuxt) accepts `nitropack` 2.14 without the out-of-range warning. Nuxt 4.7 requires `nitropack` 2.14, so every app on it was told at each build that its `nitropack` was "outside the version range this adapter was verified against". The adapter's changes to Nitro's `aws-lambda` handler apply to 2.14 as they do to 2.13: the app receives the path, the method and the binary request body of REST API, Application Load Balancer and payload 2.0 events.
- ae0f715: After a deploy, a Nuxt (Nitro) page with an `swr` or `cache` route rule no longer serves the HTML an earlier build cached, whose script files the new build doesn't have, so the page did not become interactive. The server's S3 cache now keeps each build's entries apart, under the build id that names the deployed assets. The cost: every deploy starts with a cold cache, so the first request for each entry renders or computes it again. That includes `defineCachedFunction`, `defineCachedEventHandler` and anything the app writes to `useStorage('cache')`. Entries of earlier builds are deleted after 7 days, as before. `useStorage('cache').clear()` now empties the current build's cache instead of failing with a `TypeError`.
- 7ba29e0: A Nuxt (Nitro) route rule with `isr` and no `swr` or `cache` now prints a warning at build that names the route. Nitro implements `isr` only in its Vercel, Netlify and Zeabur presets, so on AWS such a route was not cached, without a word. Not named: a rule that also sets `prerender: true` (served from S3), the `_payload.json` rule Nuxt adds for a named route, and a route under a broader `swr` or `cache` rule. The warning, and the README, point to `swr: <seconds>`, which caches the page at the edge.
- 8fb715a: A Nuxt / Nitro route rule `'/': { prerender: true }` now serves only the home page and the build's static files from S3. Behind CloudFront and the ALB it sent every path there, so server-rendered pages and API routes returned 404. HTML files at the top of `public/` (`google123.html`) are now served from S3 with or without that rule; behind CloudFront, a file there whose name a browser percent-encodes (`my page.html`) is served from S3 only with it.

  With that rule, a file at the top of `public/` is now found only under the URL a browser sends for its name: link to `/Q&A.pdf`, not `/Q%26A.pdf`. A file with `+` in its name is no longer reachable behind CloudFront; rename it. Behind an ALB, a file there with `?` or `"` in its name now fails the deploy; rename it too.

- 782e346: Nuxt / Nitro `redirect` route rules with a `/**` destination now redirect to the same URL Nitro does: `'/blog/**': { redirect: '/posts/**' }` sends `/blog/a/b` to `/posts/a/b` (it sent `/posts/*a/b`) on every front door. A rule without a status now defaults to 307, as in Nitro, and a rule the door can't reproduce (a destination ending in a single `*`) is left to the Nitro server.
- 937473c: The Nuxt image function (`@nuxt/image` with IPX) downloads each original from S3 once instead of twice. It read the metadata with a `GetObject` whose body it never consumed, so each image also left an S3 connection open, and a function instance could stop answering after about 50 images. It now reads the metadata with `HeadObject`, which the function's existing permissions cover.
- dc0b734: Next.js 16.5 and OpenNext 4.3.1 work with the Next.js adapter. The verified range is now `@opennextjs/aws` `>=3.10.0 <3.11.0 || >=4.0.0 <4.4.0`.

  - An app that doesn't declare `@opennextjs/aws` builds with 4.3.1 on Next.js 16.5.2 or later and 15.5.31 or later, and with 4.3.0 on older versions (it was 4.1.14). An app that declares a version keeps it.
  - New synth warning `@aws-cdk-blocks/hosting:OpenNextSecurityAdvisory` when the OpenNext version that builds the app is in the affected range of a security advisory OpenNext has published. It names the versions to move to: OpenNext 4.3.1 or later with Next.js 16.5.2 or later, or 15.5.31 or later on 15.x.
  - A route with `runtime = 'edge'` answers on Next.js 16.5, and one that uses `after()` answers on every version in the verified range when its function uses OpenNext's `aws-lambda` wrapper, as the generated config does. Before, OpenNext waited for work that only finishes once the response has been read.
  - An image the optimizer rejects (such as an SVG) or can't find always returns its 4xx status. For some builds it was a 500.

- da5f1e2: Redirects answered at the front door keep the query string of the request when they stay within the app, on every front door: `/old?code=1` now goes to `/new?code=1`, and a trailing-slash redirect of `/auth/callback?code=abc` goes to `/auth/callback/?code=abc`. Before, the query was lost. When the destination has a query of its own the two are merged, and for a key in both the request's value wins, as in Nitro (both stay when the query is too long to compare; see the README). Redirects to another site (any absolute URL, also one on your own domain) still drop the query, because it can hold a sign-in code; in a custom manifest, `dropQuery: false` sends it. Redirects from the `redirects` table of `astro.config` still drop the query, as Astro does. Behind an ALB, a repeated query key keeps only its last value; an ALB and a REST API send `?flag` as `?flag=`.
- 2e5d5e1: Every API Gateway REST API that Hosting creates now accepts only TLS 1.2 or later on its own `execute-api` endpoint: the server-origin and image-optimizer REST APIs behind the CloudFront door, and the REST API of the `apiGateway` door with `api: 'rest'`. Without a security policy a REST API gets API Gateway's `TLS_1_0` default, which also accepts TLS 1.0 and 1.1, and the `execute-api` hostname stays reachable next to CloudFront or a custom domain. These APIs now use `SecurityPolicy_TLS13_1_2_PQ_2025_09`, the policy the REST door's custom domain already uses (TLS 1.2 and 1.3 with the cipher suites of `TLS_1_2`, preferring hybrid post-quantum key exchange), with the `BASIC` endpoint access mode. On an existing stack each REST API is updated in place and keeps its URL, and its stage gets a new deployment; API Gateway takes about 15 minutes to apply the new policy and keeps serving requests while it does.
- b9e25f0: A new CloudFront-hosted site now answers `503` while its routes reach the edge, instead of a wrong page. On the first deploy of a site behind the CloudFront door, the distribution starts serving tens of seconds before its route table is written to the KeyValueStore, and the write then takes a few seconds to reach every edge location. Until then the edge router forwarded each request unchanged to the assets bucket: `/` came back `200 application/xml` instead of the site's page, which CloudFront could cache for a day on a static site, and every other page was not found.

  The router now answers `503 Service Unavailable` with `Cache-Control: no-store` and `Retry-After: 5` until the route table is there. That response is never cached, so the site serves normally as soon as the routes arrive. The same applies if the edge can't read the route table.

- 70c6255: `Hosting`: the deploy-time CloudFront invalidation now has `cloudfront:CreateInvalidation` only on the distribution the deploy creates, instead of on `*`. That permission is on the role shared by the stack's AWS SDK custom resources, so before this change any of them could invalidate any distribution in the account. Existing stacks need no change. The next deploy updates the policy.
- bf4b9f3: The CloudFront door no longer replaces 500 and 503 responses with the built-in "Service Temporarily Unavailable" page for an app with a server, so an API route's JSON error and the framework's own error page reach the client with their status. Two other responses pass through the same way: a 500 that API Gateway answers in front of the server (for example `{"message": "Internal server error"}` when the function is throttled), and a 503 that CloudFront generates itself (a CloudFront Function or Lambda@Edge error), which now carries CloudFront's default error body. The built-in page now answers only 502 and 504: the responses CloudFront generates when the server function fails or times out, and any 502 or 504 body the server sends itself. `errorPages.serverError` still maps 500 to the app's page. The error caching minimum TTL stays 0 for all of these statuses, so a response without caching headers is not cached; one that sets `max-age`, `s-maxage` or `Expires` is cached for that time. The SSR cache guard now also rewrites a credentialed or cookie-setting 500, 502, 503 or 504 that carries such a TTL to `private, no-store` and removes its `Expires`, even when it is already `private`, `no-store` or `no-cache`, because CloudFront ignores those directives on these statuses.
- 42c3725: On the CloudFront door, a deploy no longer serves the new build's server-rendered HTML while the router's route table still names the previous build. The server's code used to go live as soon as CloudFormation updated the Lambda function, a minute or more before the deploy wrote the route table, so the new HTML's hashed scripts returned 404 and the page never hydrated. The server origin's REST API now invokes a `live` alias that points at a published version of the function, and the alias moves to the new version right after the route table is written. CloudFront still takes up to about half a minute to copy the route table to every edge location, and an edge without it can still answer 404 for the new assets in that time. The first deploy after the upgrade adds the alias and still has the earlier ordering once. The Web Function compute and the other doors are unchanged; the README describes their ordering.
- 4bb556b: Serve static HEAD requests on the API Gateway REST door from S3 metadata when the client does not accept gzip. The response keeps the stored Content-Length without fetching the asset or honoring Range. ALB, HTTP API, and HEAD requests that accept gzip retain their existing behavior.
- fb9bc31: A SvelteKit app whose server code imports a package from its `dependencies` (for example `withAuth` from `aws-cdk-blocks/server`) now runs after a deploy. Until now the server function shipped `build/` without `node_modules`, so every server-rendered page failed with `ERR_MODULE_NOT_FOUND` while the deploy reported success. The build now bundles the server's dependencies through a build-only Vite plugin (`ssr.noExternal: true`) that a Node.js preload adds without writing to your project, and synth fails with `SvelteKitUnbundledDependencyError` when the server still needs a module that `build/` can't provide. Optional imports that the code handles failing don't fail synth, and a destroy skips the check.
- d9deb3e: `hosting-typegen` no longer crashes with `Cannot read properties of undefined (reading 'Latest')` when TypeScript 7 is installed. TypeScript 7 replaced the compiler API that typegen uses, so typegen now says so and gives the install command that adds the TypeScript 6 API beside TypeScript 7. When `typescript` is TypeScript 7 or is missing, `hosting-typegen` and `npm run typegen` write nothing and exit 0 instead of 1, so a `predev` hook no longer stops the dev server; with `--check` they still exit 1.
- 8cf0ec8: `waf: { webAclArn }` compiles without `enabled`. A web ACL of your own needed a meaningless `enabled` (ignored when `webAclArn` is set), and without it `frontDoor: { features: { waf: { webAclArn } } }` failed with an error naming the stacked door's settings. The `waf` setting now takes the new `HostingWafSettings`: either `enabled` or `webAclArn`. `HostingWafConfig` is unchanged (`enabled` stays required), and a door built with `defineFrontDoor` still receives `features.waf.enabled` as a boolean (`false` when only `webAclArn` was given). An empty `webAclArn` without `enabled` now fails synth with `InvalidFrontDoorSettingError` instead of attaching no web ACL.
- 8d817ff: Stage local data migration copies outside the block data by default so interrupted copies do not appear as extra FileBucket objects.
- 1252790: `KnowledgeBase` with a local folder source now starts a new Bedrock ingestion job when a deploy adds, edits or deletes a document. Before, only the first deploy started a job, so Bedrock kept serving the old documents and `isSynced()` returned `true` from that first job. The `StartIngestion` call now carries a fingerprint of the uploaded content as its job description, so a deploy with unchanged documents leaves the template as it is and starts no job. Bedrock runs one ingestion job per data source at a time, so when the previous job is still running, the deploy (or its rollback) now waits for it at `StartIngestion`, then starts the new job, instead of failing or leaving the stack in `UPDATE_ROLLBACK_FAILED`. It waits up to 45 minutes; after that the deploy finishes without a new job. A new `IngestionStatus` stack output per knowledge base says whether a job was started and, if not, gives the `aws bedrock-agent start-ingestion-job` command to run. `StartIngestion` is now a `Custom::BlocksKnowledgeBaseIngestion` resource backed by one provider per stack, so the first deploy after upgrading replaces the old `Custom::AWS` resource. An `s3://` source is unchanged: after you change its objects, start a sync yourself.
- a88a277: `KnowledgeBase.retrieve()` no longer stays slow for the life of the process after Bedrock throttles it once. Parallel calls run at full speed again 30 seconds after the last throttle; before, five parallel calls could take seconds instead of about 100 ms. While throttling continues, calls are paced as before, and a throttled call is now tried up to four times instead of three. A call that Bedrock throttles on every attempt therefore takes longer to fail.
- 9f3dcff: `KnowledgeBase.retrieve()` now checks its `filter` before searching, in local development and on AWS, and rejects a filter that would not narrow the search with `KnowledgeBaseValidationError`. That covers `filter: null`, `filter: {}`, a key without a condition object, an operator other than `equals`, and an `equals` that is missing, not a string, or empty. Before, `null` and `{}` ran an unfiltered search on both runtimes, the local mock matched a condition without `equals` against every document that lacked the key, and AWS sent that condition to Bedrock without a value. Omitting `filter` (or passing `undefined`) still searches the whole knowledge base. Code that passed `filter: {}` or an `equals: ''` condition was previously accepted and now throws; omit `filter` to search everything. `asAgentTool()` uses the same check.
- c8c979c: In local development, `KnowledgeBase` now reads string attributes from a `.metadata.json` file in Bedrock's simplified format (`"category": "deployment"`). Before, the mock dropped them without a message, so a `filter` on such a key returned no results locally. Number, boolean, and list attributes are still left out locally. Editing a `.metadata.json` file now also rebuilds the local cache; before, the old metadata stayed until a document changed.
- 3859e47: On AWS, `KVStore` `getBatch`, `putBatch` and `deleteBatch` now send up to 16 DynamoDB requests at a time instead of one after another, share that limit between parallel batch calls on one store, and slow down while DynamoDB throttles, so a large batch finishes much sooner, and when a request fails the entries already written are no longer always the first ones of the batch.
- d26646e: In local development, a dev server killed while `KVStore` writes its data file no longer leaves the file cut short, which made the store empty at the next start. The store now writes a temporary file and renames it over `store.json`. Deployed apps are not affected.
- cd5cbb5: In local development, a failed `KVStore.put()` no longer leaves the rejected value in memory where a later write could save it to disk.
- a35c102: In local development, when `KVStore` can't save its data file and can't remove its temporary file either, the error you see is now the one from the save. The `KnowledgeBase` design notes say which throttling failure rates come from a model of Bedrock.
- adcc277: Add `appendToList(key, field, items)` to `KVStore`. It appends items to a list field of a stored object value in one atomic step and returns the new list, so two callers that append at the same time no longer lose an append to a `get` and `put` of the whole value. On AWS it is one DynamoDB `UpdateItem` with `list_append`; the local mock applies the same change with no `await` between its read and its write.

  The key must hold a value: a key with no value throws `ConditionalCheckFailedException` (409, not retriable), so a stored value keeps passing the schema. A field that is absent starts as an empty list. With a `schema`, the items are validated against the schema of the field before the call. Items the AWS SDK cannot send to DynamoDB, such as `NaN` or a `Date`, throw `ValidationFailedException` in both runtimes. The field cannot be a key field, an indexed field, or the `ttl` field, and the TypeScript types accept only list fields and their element type.

- 82bc015: `KVStore` cursors now carry a tag of the store that issued them, so `query()` and `scan()` reject a cursor from another store with the same key shape with `InvalidQueryException`, while cursors issued by 1.0.0 are still accepted.
- 101b18c: `KVStore` now rejects an index name that DynamoDB doesn't accept (3 to 255 characters, each a letter, a digit, `_`, `-` or `.`). The constructor throws `KVStoreErrors.InvalidQuery`, naming the store, the index and the rule, both locally and at synth. Before, such a name worked locally and passed synth, and the deploy then failed minutes in.
- 4ebc833: In a sandbox, a KVStore index change that DynamoDB refuses no longer leaves the stack without its table. The index manager now checks index names before it deletes the table and, if DynamoDB refuses the new table or the wait for the delete fails, creates the table again with its previous indexes and settings and writes its items back before it fails. The next deploy with the cause fixed then works. Status checks after the delete are tried again on throttling and 5xx errors, the SDK retries `LimitExceededException` (too many table operations at once in the account), and a `CreateTable` answered with `ResourceInUseException` is checked before anything else is created or written, so a table created by a call whose response was lost gets its items back.
- 1ed6e32: The `KVStore` tests no longer depend on an expiry date in January 2027. Behavior is unchanged.
- e9f4af0: `KVStore` now throws a named `ValidationFailedException`, on the mock and on AWS, for a value, number key, condition operand or `ttlSeconds` that the AWS SDK cannot send to DynamoDB (such as `NaN`, `Infinity`, a `Date`, a symbol or a number outside the safe integer range), where AWS previously returned a 500 with no error name, and the mock now also rejects such a number key or query operand on `get`, `delete` and `query`, which it previously accepted.
- 2de6d30: Type the list that KVStore `appendToList()` returns as the stored list, using the input type of the schema, so a schema that transforms or brands its values no longer gives a type the value does not have. A schema that only brands its list items now returns the unbranded item type.
- 572ac31: Return schema-transformed arrays from KVStore reads while preserving undeclared stored fields outside those arrays.
- e18fc25: Fix stack deletes that failed with `The function could not be updated due to a concurrent update operation` (Lambda, status code 409) and had to be run again. CloudFormation deleted the `AWS::Lambda::Permission` resources of one function in parallel. They now depend on each other, so CloudFormation creates and deletes them one at a time. This includes permissions the app grants on a CDK Blocks function in the same stack.

  The backend's REST API and the server and image REST APIs of `Hosting` now use one invoke permission per function instead of two per method. It lets API Gateway invoke the function from any stage, method and path of that one API; before, each permission named one method and path of the deployed stage or of the console's test stage. On the next deploy, CloudFormation creates the new permission before it removes the old ones. It still removes the old ones in parallel, so that first deploy can show `DELETE_FAILED` events with the same 409. CloudFormation tries each delete up to three times. If one still fails, the deploy succeeds and the old statement stays in the function's policy; it allows nothing the new permission doesn't, and `aws lambda remove-permission` removes it.

- 89d006b: `Logger` now validates its `level` option at runtime. A level is matched case-insensitively, so `'WARN'` works. An unknown level such as `'verbose'` falls back to `'info'` and logs one warning, where before it silently dropped every line, including `error()`. That warning includes the logger's `defaultContext`, and under `cdk synth` an unknown level also adds a CDK warning (`@aws-cdk-blocks/bb-logger:unknownLevel`). The aliases `'warning'`, `'trace'` and `'fatal'` are accepted as `'warn'`, `'debug'` and `'error'`.
- c6cd41c: Serialize an object that appears more than once in a log context instead of marking it circular. `log.info('x', { a: o, b: o })` now logs `b` in full instead of `"[Circular]"`; only a reference back to an object on its own path is replaced with `"[Circular]"`. One object is written out at most 8 times per log entry, and later references to it are replaced with `"[Repeated]"`, so a deeply shared object graph cannot produce an oversized line.
- 8e2da51: `npm run deploy` and `npm run destroy` now handle an app whose `Hosting` adds a second stack in us-east-1 for the CloudFront 5xx alarm (an app outside us-east-1 whose stack has a resolved `env`).

  - **Destroy.** `npm run destroy` deletes the production stack and the CloudFront monitoring stack Hosting added for it, from the assembly it checked, and nothing else. Before, it passed no stack to `cdk destroy`, which refuses an app with two stacks. It stops before deleting when another stack depends on the production stack, and lists the stacks the production stack depended on, which it never deletes. A destroy that stopped halfway can be run again.
  - **Destroy retry.** When a production destroy fails and retries, it no longer empties every S3 bucket of the app's stacks. It empties only a bucket that CloudFormation could not delete in that attempt because it still holds objects, so a bucket the stack retains keeps its data. Both destroy commands make their own AWS calls with the credentials CDK uses (access keys before `AWS_PROFILE`), only in the account those credentials were verified for, and name that account as the expected bucket owner.
  - **Deploy.** `npm run deploy` synthesizes first, checks that CDK is bootstrapped in every Region the app's stacks deploy to, then deploys that assembly. A missing bootstrap in us-east-1 now stops the deploy before anything is created, with the `cdk bootstrap` command to run.
  - **Two commands in one checkout.** Each deploy and destroy synthesizes into its own directory under `.cdk-blocks-sandbox/` and reads its own outputs file, then copies the assembly to `cdk.out` (or `output` in `cdk.json`) and replaces `outputs.production.json` after a successful deploy. `deploy`, `destroy`, `sandbox`, `sandbox:deploy` and `sandbox:preview` hold a lock (`.cdk-blocks-sandbox/synth.pid`) while they generate the client and synthesize; a second command started meanwhile stops at once and names the first.
  - **Hosting.** The us-east-1 monitoring stack no longer raises aws-cdk-lib's `@aws-cdk/core:crossStackReferencesDefaultStrong` warning: it sets the cross-stack reference strength to `strong`, the default, unless the app chose one.
  - **Pipeline.** Inside a pipeline, an app file that passes `CDK_DEFAULT_ACCOUNT` and `CDK_DEFAULT_REGION` to its stack gets the stage's account and Region, not those of the pipeline's own synth.

  With `BLOCKS_LOG_LEVEL` unset, `verbose` or `debug`, a deploy prints the CDK CLI's synth lines and each construct warning twice (once for the synth, once for the deploy). A `build` command in `cdk.json` still runs once.

- 3fce2ab: Next.js on-demand revalidation (`revalidateTag`, `revalidatePath`, `res.revalidate`) now reaches the CloudFront cache. Behind the CloudFront door the Next.js server invalidates the revalidated pages on the distribution, so the edge stops serving the old page for the rest of its `s-maxage` (up to 1 day). The server gets `cloudfront:CreateInvalidation` on its own distribution only, and reads the distribution id from an SSM parameter. This applies when the adapter generates `open-next.config.ts` and the build uses `@opennextjs/aws` 4.1.14 or later; see "On-demand revalidation (Next.js)" in the Hosting README for the cases it doesn't cover and their workaround.
- 181fdbb: Next.js on Lambda now gzips its streamed server responses for clients that accept gzip, behind the CloudFront door and behind `apiGateway` with `api: 'rest'`. Before, the server sent them with `content-encoding: identity` and no `Content-Length`, so CloudFront could not compress them and every page's HTML reached the browser uncompressed. A compressed response drops the page's uncompressed `Content-Length`, every response from the wrapper carries `Vary: Accept-Encoding`, and a client that refuses gzip with `q=0` gets an uncompressed body. The README now also states that the ALB and API Gateway doors otherwise compress static files only, how a Lambda Web Adapter server (Astro, SvelteKit, Nitro's `node-server` preset) can compress its own server responses there, and that Next.js on Lambda (its wrapper sets `Content-Encoding` itself) and Nitro's `aws-lambda` preset (its handler turns a text-typed body into a UTF-8 string, which corrupts a compressed one) must not.
- ad0d6e9: CloudFront keeps an idle connection to a regional API Gateway API open for up to 60 seconds, and to an Application Load Balancer for up to 50 seconds, instead of 5. A request that arrives within that time can reuse the connection instead of waiting for a new one to the stack's Region. This covers server-rendered pages (Next.js, Nuxt, SvelteKit, Astro on `compute.type: 'lambda'`), Nuxt images, the API of a backend with `apiFrontDoor: 'cloudfront'`, and the stacked CloudFront and ALB front door. API calls of a backend on the default `apiFrontDoor`, and API calls through a custom front door (`frontDoor: { kind: 'custom' }`), are unchanged. If you lowered the idle timeout of a CDK Blocks load balancer that CloudFront reaches, keep it above 50 seconds. The next deploy updates the distribution in place.
- d19d807: Preserve dollar signs in PostgreSQL identifiers when binding positional parameters through the RDS Data API.
- 8cf1255: The logs of the Lambdas that run custom resources during a deploy now expire. These Lambdas are the provider framework functions for `AppSetting` secrets, `Database` migrations and `KVStore` indexes, plus Hosting's ISR tag-table seed and route-store writer. They used to log to `/aws/lambda/<function>`, which Lambda creates with no retention, so those logs were kept forever. Each one now logs to a log group the stack creates and deletes.

  - `AppSetting`, `Database` and `KVStore`: the retention is `defaults.logRetention`.
  - Hosting's ISR tag-table seed: the retention is `compute.logRetention`, or two weeks by default, the same as the revalidation worker. Its handler moves to the same log group.
  - Hosting's route-store writer: the retention is one month. Its handler moves to the same log group.

  The roles of these Lambdas, and of the handlers they call, now deny `logs:CreateLogGroup`, as `Auth`'s deploy-time Lambdas already did. A log line flushed after the stack has deleted a group can no longer recreate that group, with no retention, outside the stack.

  Upgrading doesn't adopt or delete the `/aws/lambda/<function>` log groups that these Lambdas already created on a deployed stack. Those groups still keep their logs forever and stay behind when the stack is deleted. After upgrading, set a retention on them or delete them. Their names are `/aws/lambda/` followed by the function name, which CloudFormation usually starts with the stack name.

- 42e947d: The links to the design decisions in the `DESIGN.md` of `@aws-cdk-blocks/auth-common` and `@aws-cdk-blocks/bb-kv-store` now open on GitHub. They pointed at a file outside the published package, so they were dead on npm and in `node_modules`.
- 598864b: Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.
- 48ee236: Correct published Realtime and Agent documentation to describe API Gateway WebSocket and DynamoDB rather than the previous AppSync or IoT architecture.
- 602ca2a: A Realtime client tries to reconnect within half a second after its WebSocket drops, where it used to wait 1 second, so it misses fewer messages. If that attempt fails it retries as before, with random waits added so clients that are cut off together do not reconnect together. When the server stays unreachable, the client now gives up after 6 attempts with waits of 31 to 48 seconds in total, where it used to give up after 5 attempts with waits of 31 seconds. While a server is down, a single client therefore comes back somewhat later than before: after 1 second of downtime it is connected again after about 1.9 seconds instead of 1.4, after 10 seconds after about 19 seconds instead of 16.

  The waits count only the time between attempts. Each attempt adds the time it takes to fail, and as before the client sets no time limit for a connection that stalls without failing.

  When two subscriptions on a channel use the same callback function, unsubscribing one no longer silences the other. The function is still called once per message, until every subscription that uses it has unsubscribed.

  The subscriptions of a channel share one stored token. A subscribe from a handle that the app kept no longer replaces it with an older one, and a reconnect of the deployed client uses the newest connect token that a subscribe brought.

- cb1dc82: Server-side `Realtime` subscribers in the same process now each receive their own copy of a published message, in the JSON form a WebSocket delivers. Before, the local mock (and, on AWS, same-process delivery before a subscriber's socket was live) handed every handler the publisher's object, so a handler that mutated its message changed it for the next handler and for the publisher, and values such as a `Date` arrived unconverted.
- 4393287: With `defaults.accessLogging` on, the Realtime WebSocket stage now also has execution logging at `INFO`, next to its JSON access logs. Data trace stays off, so message bodies are not logged. It uses the account-level API Gateway CloudWatch Logs role the access logs already need, so no second `AWS::ApiGateway::Account` is created. The execution log group (`/aws/apigateway/{apiId}/rt`) gets the stack's log retention and removal policy, instead of being left with no expiry outside the stack. A small custom-resource Lambda (CDK's `LogRetention`) applies them and reuses the group if it already exists, so turning `accessLogging` off and on again deploys cleanly. With `accessLogging` off (the default in both presets) nothing changes.
- f9a6e94: Remove test assertions that duplicate what each test already checks about the current behavior. Tests only; no behavior change.
- 98c16a1: Removed source files that nothing imported and that no package export points to. Behaviour and the public API are unchanged.
- fe709b2: When `npm run sandbox:destroy` retries, it now empties only the buckets that CloudFormation could not delete because they still hold objects. It no longer empties a bucket that the sandbox keeps (`removalPolicy: 'retain'`). It synthesizes the app once, into its own directory under `.cdk-blocks-sandbox/`, and while another command of the same checkout is synthesizing it waits for up to three minutes.
- f11f0a6: A framework-generated key in Secrets Manager (such as the `Auth` session secret) now grants the execution role `kms:Decrypt` through Secrets Manager when the secret has a customer-managed key, so reads no longer fail with `AccessDeniedException`.
- 81190fd: The local mock now seeds a `generate: true` secret the way Secrets Manager does: 32 characters from its default set of letters, digits and punctuation, with at least one of each. It used to seed a URL-safe base64 string, so code that put the value into a URL, header or connection string without encoding it worked locally and failed on AWS.
- 8ebe82f: Preserve literal string values validated by a schema in the local Secret mock, including versioned reads, while retaining legacy JSON-object decoding.
- 1cd3cc2: `Secret.put()` now rejects an empty, non-string or over-65,536-byte value with `SecretErrors.ValidationFailed` and `Secret.get()` returns `null` for a version id Secrets Manager cannot accept, both locally and on AWS, and `AppSetting.put('')` on a `secret: true` setting, which used to succeed and leave every later `get()` failing, now throws `AppSettingErrors.ValidationFailed` on write.
- 9fcc002: The shared API Gateway REST API now accepts only TLS 1.2 or later on its `execute-api` endpoint, and its stage is traced in X-Ray when the app contains a `Tracer`.

  - **TLS.** Without a security policy, a REST API gets API Gateway's `TLS_1_0` default, which also accepts TLS 1.0 and 1.1. The gateway now sets an enhanced security policy for its endpoint type with the `BASIC` endpoint access mode: `SecurityPolicy_TLS12_2018_EDGE` on the default edge-optimized endpoint, and `SecurityPolicy_TLS13_1_2_PQ_2025_09` (TLS 1.2 and 1.3, preferring hybrid post-quantum key exchange) on the `REGIONAL` endpoint of the `cloudfront` API front door. Clients that only speak TLS 1.0 or 1.1 can no longer connect. On an existing stack the REST API is updated in place and keeps its URL; API Gateway takes about 15 minutes to apply the new policy and keeps serving requests while it does.
  - **Tracing.** An enabled `Tracer` already turns on X-Ray Active tracing on every compute. It now also turns on X-Ray tracing on the gateway's stage, so a trace starts at API Gateway. Without a `Tracer` the stage is not traced, as before.

- ae00f24: The test helper that checks every IAM role carries `defaults.permissionsBoundary` and is listed in the IAM report now has one definition in `@aws-cdk-blocks/core` instead of a copy in five packages' tests. Behaviour is unchanged.
- bff967a: Fix migration of existing local Building Block data with long filenames. The migration uses a short temporary name and still leaves files already present at the destination untouched.
- 9316f20: Generating the OpenRPC spec of an app that uses the Auth Block is faster: the type extractor parses each source file once instead of twice. The generated spec does not change.
- 280d9c6: `npm run spec` (`cdk-blocks generate spec`) now describes the parameters and results of an API namespace that `cdk-blocks/index.ts` re-exports from another file (`export { orders } from './orders.js'`, `export * from './orders.js'`, or an import followed by `export { orders }`) or exports under another name (`export { orders as shop }`). Before, the OpenRPC spec, and the native clients generated from it, described every method of such a namespace as `unknown`. The same now holds for a namespace that exists only in some configurations (`export const socialApi = social?.createApi()`), and for a method written as a function-valued property (`ping: async (count: number) => …`) of a namespace constructed in the entry file. A method tagged `@blocksSkipCodegen` is now left out of the spec when its namespace is defined in another file, as it already was for one defined in the entry file. When the spec still has no TypeScript types for a method, `generate spec` now prints a warning that names it.
- d56734c: The stacked door's edge now uses the CloudFront door's security headers. By default that is AWS's managed `SecurityHeadersPolicy`, so a security header the server sets itself (for example `X-Frame-Options: DENY` from middleware) reaches the browser instead of being replaced at the edge. The edge no longer adds a default `Content-Security-Policy`, and its default `Strict-Transport-Security` is the managed policy's (`max-age=31536000`, and a server-set value wins), as on the CloudFront door. To keep a CSP on responses that don't carry one, emit it from the app, or set `features.edge.contentSecurityPolicy` (the edge then sets that CSP and fixed values for the other security headers, which replace the server's). With `features.edge.contentSecurityPolicy` set, the edge gets the same custom policy as the CloudFront door with `contentSecurityPolicy`. The edge also no longer creates its own response headers policy by default, so it uses none of the account's response headers policy quota.
- 80fecc3: A refresh through the stub IdP now keeps the scope granted at sign-in. Before, every refresh answered `openid email profile`, even for a sign-in that asked for less. A refresh token the stub issued before this change still refreshes, to `openid email profile` as before. Rotation and revocation are still remembered per Lambda instance, so on a sandbox a spent or revoked refresh token can still refresh at another instance.
- 4fa8ff6: Telemetry no longer removes `stackId` from `.cdk-blocks/config.json`, or from the same file in a folder that still has its old name. When that file was not valid JSON, for example because of a trailing comma, a merge conflict or a byte order mark, the first command that sent a usage event replaced it with a file that held only a telemetry project ID. Commands that started at the same time could also lose `stackId` from a valid file. A file that is not valid JSON now stays unchanged, and a valid one is replaced in one step.
- 604ba1b: Telemetry sends now wait up to 3 seconds for an answer from the telemetry endpoint, up from 500 ms, so fewer usage events are lost on a slow network. The wait covers the DNS lookup and the connection as well as the answer. The send still runs in a separate background process, so a CLI command never waits for it and its exit code does not change.
- e2a0626: Stop inheriting expired local trace contexts in work that outlives a segment. Use the nearest open ancestor, or start a new trace if its root has already ended.
- 750dd28: The local `Tracer` mock now keeps overlapping top-level `startSegment` calls, such as concurrent dev-server requests, in separate traces. Each keeps its own trace ID, root annotations, root metadata and child segments, and nested segments, including ones run in parallel, attach to the parent in their own async chain. When a segment's function throws a value that is not an `Error`, such as `undefined`, `null` or a string, the local mock now rethrows that value unchanged instead of a `TypeError`, as the AWS runtime does. The recorded segment error follows X-Ray: a string is recorded as the message, and `undefined`, `null` and other non-object values record no error.
- fe668e7: `npm run dev` no longer loads the TypeScript compiler on every backend save to look for `secret()` and `config()` calls when the source text shows there are none. An app with a file that contains a backslash, or that has the word `secret` or `config` and imports from a module that exports those functions (such as `aws-cdk-blocks`), is still parsed. The generated types are the same. When no file needs parsing, `npm run typegen`, with or without `--check`, also no longer fails if `typescript` is not installed.
- 4a999ab: Internal helpers that were only used inside their own file are no longer exported from that file. Nothing reachable through a package entry point changed.
- 12fe4bd: fix(blocks): `npm run vendorize <pkg> -- --force` no longer deletes the vendored copy it re-vendorizes from, and a vendorized `bb-database` keeps building and keeps its CLI

  - Re-vendorizing an already-vendorized package with `--force` used to delete `vendor/<pkg>/` first. `node_modules/<pkg>` links to that same folder, so the command then failed with "does not include src/ directory", and the app could no longer import `aws-cdk-blocks`. It now downloads the published source of the vendored version (`npm pack <pkg>@<version>`, from the app's registry) before it changes anything. It builds the new copy next to the old one and swaps it in only when the copy is ready. If the download or `npm install` fails, the previous `vendor/<pkg>/` and `package.json` are restored. A vendored `version` that is not a published version is refused, and nothing changes. If the command is killed during `npm install`, the next run prints where the previous copy is (`vendor/.vendorize-<id>/old/`) and which leftover folders you can delete.
  - The vendored `package.json` keeps the package's `bin` commands. Only `src/` is copied, so each command runs its `src/` entry through `tsx`, and the vendored package now depends on `tsx` 4.9.0 or later. After `npm run vendorize @aws-cdk-blocks/bb-database`, `node_modules/.bin/bb-database` is still there, so `npx bb-database` works and runs your edits to `vendor/bb-database/src/`.
  - The vendored `package.json` keeps the package's `@types/*` devDependencies, so `npm run build` passes after vendorizing `@aws-cdk-blocks/bb-database` (it failed with `TS7016` for `pg`).
  - The generated `VENDORIZE.md` gives commands that work as written. To re-vendorize: `npm run vendorize <pkg> -- --force`, which now keeps the package resolvable. To revert: `npm update <pkg>`, because `npm install` kept the lockfile link to the deleted folder. To compare against upstream, it now uses `npm pack`, because the old one-liner failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

- 01259a7: Use the remaining deploy `--wait-live` time for the CloudFront invalidation check after fetching the runtime config.
- 1f7712c: On Windows, `npm run dev` now starts when the pidfile a hard-killed dev server left behind names a pid that Windows has since given to another process. A live pid counts as the recorded dev server only if its process started before the pidfile was written. When Windows can't say when the process started (for example `powershell.exe` can't run), the pid still counts as the dev server, so the start is refused as before.
- Updated dependencies [62eb34e]
- Updated dependencies [2cc74da]
- Updated dependencies [2cc74da]
- Updated dependencies [a6e4851]
- Updated dependencies [4134d59]
- Updated dependencies [c2c7531]
- Updated dependencies [833ccff]
- Updated dependencies [8c36cae]
- Updated dependencies [296e9ee]
- Updated dependencies [da78db0]
- Updated dependencies [8a7e577]
- Updated dependencies [3189cc7]
- Updated dependencies [3064c36]
- Updated dependencies [2cc74da]
- Updated dependencies [a255cab]
- Updated dependencies [3c96912]
- Updated dependencies [df8b3c0]
- Updated dependencies [ba17e13]
- Updated dependencies [1e88d52]
- Updated dependencies [42eaaa7]
- Updated dependencies [74a0338]
- Updated dependencies [b502826]
- Updated dependencies [cdac5f3]
- Updated dependencies [ecc30c6]
- Updated dependencies [2fdfac1]
- Updated dependencies [8dbfa78]
- Updated dependencies [4d0a639]
- Updated dependencies [6ddecd9]
- Updated dependencies [722180b]
- Updated dependencies [10e476a]
- Updated dependencies [296e9ee]
- Updated dependencies [e83b4a6]
- Updated dependencies [9973910]
- Updated dependencies [cac270f]
- Updated dependencies [2af2c51]
- Updated dependencies [557f84a]
- Updated dependencies [0ed658e]
- Updated dependencies [a192583]
- Updated dependencies [ebbf89a]
- Updated dependencies [e5c661f]
- Updated dependencies [e103a68]
- Updated dependencies [88e67ad]
- Updated dependencies [62eb34e]
- Updated dependencies [b5cc142]
- Updated dependencies [c7da235]
- Updated dependencies [d8b3d99]
- Updated dependencies [eccd935]
- Updated dependencies [5df8265]
- Updated dependencies [8f4d84d]
- Updated dependencies [22cad05]
- Updated dependencies [d7e40f3]
- Updated dependencies [a2ddda2]
- Updated dependencies [1603858]
- Updated dependencies [3d73cc2]
- Updated dependencies [98c16a1]
- Updated dependencies [5ae853c]
- Updated dependencies [f1dc1fd]
- Updated dependencies [8ab98f2]
- Updated dependencies [8d9b5e7]
- Updated dependencies [2937f64]
- Updated dependencies [d59d548]
- Updated dependencies [bdac75d]
- Updated dependencies [0f0c781]
- Updated dependencies [95bfa10]
- Updated dependencies [848b6f4]
- Updated dependencies [d3d658b]
- Updated dependencies [8fc2801]
- Updated dependencies [cd1234e]
- Updated dependencies [5290e0a]
- Updated dependencies [e114168]
- Updated dependencies [ee0fcee]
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
- Updated dependencies [e657fe6]
- Updated dependencies [11a46bd]
- Updated dependencies [2c2bfed]
- Updated dependencies [3ebe02d]
- Updated dependencies [6938505]
- Updated dependencies [4c96c54]
- Updated dependencies [e1c5c6f]
- Updated dependencies [3c9aa01]
- Updated dependencies [6a60256]
- Updated dependencies [8e7be9a]
- Updated dependencies [d0e4fba]
- Updated dependencies [e9be272]
- Updated dependencies [bee8c56]
- Updated dependencies [4e74182]
- Updated dependencies [20200b8]
- Updated dependencies [ec0ab1c]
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
- Updated dependencies [f8de1e6]
- Updated dependencies [23386c6]
- Updated dependencies [50fc4a6]
- Updated dependencies [e810a67]
- Updated dependencies [ab336e7]
- Updated dependencies [1a5af9b]
- Updated dependencies [9918a17]
- Updated dependencies [10e476a]
- Updated dependencies [5bb9e0b]
- Updated dependencies [e973876]
- Updated dependencies [cf4e705]
- Updated dependencies [1ecd06a]
- Updated dependencies [901710f]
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
- Updated dependencies [8d817ff]
- Updated dependencies [a1898e8]
- Updated dependencies [1252790]
- Updated dependencies [a88a277]
- Updated dependencies [64b6201]
- Updated dependencies [e452bb3]
- Updated dependencies [9f3dcff]
- Updated dependencies [c8c979c]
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
- Updated dependencies [4adebcd]
- Updated dependencies [2fa0863]
- Updated dependencies [51cdc0f]
- Updated dependencies [89d006b]
- Updated dependencies [c6cd41c]
- Updated dependencies [8e2da51]
- Updated dependencies [3fce2ab]
- Updated dependencies [181fdbb]
- Updated dependencies [ad0d6e9]
- Updated dependencies [d19d807]
- Updated dependencies [8cf1255]
- Updated dependencies [30298fe]
- Updated dependencies [42e947d]
- Updated dependencies [598864b]
- Updated dependencies [48ee236]
- Updated dependencies [b16f2d6]
- Updated dependencies [4bc9645]
- Updated dependencies [7b5a1d5]
- Updated dependencies [602ca2a]
- Updated dependencies [90a36ef]
- Updated dependencies [cb1dc82]
- Updated dependencies [4393287]
- Updated dependencies [162c766]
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
- Updated dependencies [d56734c]
- Updated dependencies [e44f03d]
- Updated dependencies [80fecc3]
- Updated dependencies [dcbc505]
- Updated dependencies [4fa8ff6]
- Updated dependencies [604ba1b]
- Updated dependencies [e2a0626]
- Updated dependencies [750dd28]
- Updated dependencies [fe668e7]
- Updated dependencies [4a999ab]
- Updated dependencies [bd16eaa]
- Updated dependencies [01259a7]
- Updated dependencies [1f7712c]
  - @aws-cdk-blocks/core@1.1.0
  - @aws-cdk-blocks/bb-agent@1.1.0
  - @aws-cdk-blocks/hosting@1.1.0
  - @aws-cdk-blocks/bb-app-setting@1.0.1
  - @aws-cdk-blocks/bb-async-job@1.0.1
  - @aws-cdk-blocks/bb-auth@1.1.0
  - @aws-cdk-blocks/auth-common@1.0.1
  - @aws-cdk-blocks/bb-database@1.0.1
  - @aws-cdk-blocks/bb-file-bucket@1.1.0
  - @aws-cdk-blocks/bb-metrics@1.1.0
  - @aws-cdk-blocks/bb-realtime@1.0.1
  - @aws-cdk-blocks/bb-compute@1.0.1
  - @aws-cdk-blocks/bb-container-compute@1.0.1
  - @aws-cdk-blocks/bb-cron-job@1.0.1
  - @aws-cdk-blocks/bb-dashboard@1.0.1
  - @aws-cdk-blocks/bb-email-client@1.0.1
  - @aws-cdk-blocks/bb-knowledge-base@1.1.0
  - @aws-cdk-blocks/bb-kv-store@1.1.0
  - @aws-cdk-blocks/bb-lambda-compute@1.0.1
  - @aws-cdk-blocks/bb-logger@1.0.1
  - @aws-cdk-blocks/bb-secret@1.0.1
  - @aws-cdk-blocks/bb-tracer@1.1.0

## 1.0.1

### Patch Changes

- cb4a827: New apps get short task scripts, such as `"dev": "cdk-blocks dev"`. The scripts call the `cdk-blocks` bin that `aws-cdk-blocks` now installs. Run the tasks with `npm run <task>`, as before. Scripts in the 1.0.0 form, `node --input-type=module -e "import 'aws-cdk-blocks/run'" -- <task>`, keep working. `npm run migrate` shortens each generated one to `cdk-blocks <task>`.

  When you add AWS CDK Blocks to a project that already depends on `aws-cdk-blocks` with another range, `create-blocks-app` keeps your range and prints a warning: the added scripts call the `cdk-blocks` bin, and `aws-cdk-blocks` 1.0.0 does not have it.

- bf9f0f0: The changelogs that ship in `docs/` are shorter. Each entry says what changed and what you have to do.
- 8832b3c: The unit tests of both packages no longer send usage events. They run with the CDK CLI telemetry opt-out set, and the telemetry tests that turn telemetry back on point it at a local endpoint. No change to the published packages.
- Updated dependencies [8832b3c]
  - @aws-cdk-blocks/core@1.0.1

## 1.0.0

The first stable release. The changes since 1.0.0-rc.2 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0, 1.0.0-rc.1 and 1.0.0-rc.2.

### Changes since `@aws-blocks/blocks` 0.x

- The package is now `aws-cdk-blocks`. Install it in place of `@aws-blocks/blocks`, and change the import specifiers.
- be8864c: Check conversation ownership in `stream()`, `resume()`, `getConversation()` and `getPendingInterrupts()`, and scope `getChannel()` to the caller.
- c4e4e67: Scope `inferenceOnly` sessions to the user by default.
- 5f55dac: A web frontend served from another origin than its API can sign in with a federated provider.
- 5f55dac: `Auth` can share its user pool with a frontend that signs in directly against Cognito, such as one built with the Amplify client libraries.
- 5f55dac: Adds `AuthErrors`, the auth error names, with the `AuthErrorName` type and the `isAuthError()` and `isAuthErrorName()` guards.
- 5f55dac: `AuthBasic`, `AuthCognito` and `AuthOIDC` are removed.
- c95d7c7: `Auth` lets you keep end users from writing an attribute your app relies on for authorization.
- 5f55dac: Show local social and SAML sign-in as unavailable.
- 5f55dac: The local user pool can check authenticator-app (TOTP) codes as Cognito does.
- 5f55dac: `Auth` options: a block-level `store` and one `providers` map.
- 5f55dac: Accept a `Secret` as a provider client secret.
- 5f55dac: `Auth` can send its user pool's email through your own Amazon SES identity, with the `email` option.
- 5f55dac: Add auth test helpers to `aws-cdk-blocks/utils`.
- 5f55dac: A signed-in user can set up an authenticator app (TOTP) through `auth.createApi()`, with no backend code.
- 5f55dac: `subscribeAuthState`, `getAuthStateSnapshot` and a shared auth-state store behind `submitAuthAction`. A sign-in or sign-out reaches every component and tab once.
- 5f55dac: Add `Auth` (`@aws-cdk-blocks/bb-auth`), the single authentication Building Block, exported from `aws-cdk-blocks`.
- 7c1eec5: An app that deployed a SQL block of an earlier release keeps its database.
- c67048e: `Database` is the only SQL block. `@aws-blocks/bb-data` and `@aws-blocks/bb-distributed-data` are removed. See "Upgrade from `@aws-blocks/bb-data`" in the `bb-database` README.
- 7c23ab9: Upload URLs carry signed constraints, download disposition is opt-in, key validation is stricter, and invalid input returns 400.
- 684e22d: `npm run dev` starts the Nuxt and Astro dev servers.
- b2eb306: Lifecycle tasks return 0 for success, 1 for failure, 2 for invalid usage and 130 for an interruption. `--output json` gives a structured result.
- 792e269: Migration moves recognized generated script wrappers to package tasks and carries generated dev settings into `package.json#blocks.dev`.
- a34c850: The documentation tasks read the docs shipped with the installed `aws-cdk-blocks`, including in hoisted workspaces.
- c42ba42: The hidden `.blocks/` folder is now `.cdk-blocks/`, and local data moves from `.bb-data/` to `.cdk-blocks/local/data/`.
- 703238f: The scaffolded backend folder is `cdk-blocks/` instead of `aws-blocks/`.
- 45a05d1: The per-deploy state directory is now `.cdk-blocks-sandbox/`.
- 1de6ea4: The reserved URL prefix is now `/cdk-blocks/` (`/cdk-blocks/api`, `/cdk-blocks/auth/*` and others). `/aws-blocks/` still works as an alias.
- 9ebf67a: An API namespace can run on a `container` compute.
- 5f55dac: Opt in to HTTP error statuses for an API namespace.
- 4665f81: `defaults.appIdentity` gives each app an identity, so many apps can share one AWS account.
- 8894669: Telemetry follows your CDK CLI telemetry setting. The old opt-out (`AWS_BLOCKS_DISABLE_TELEMETRY`) is removed. To opt out, run `cdk cli-telemetry --disable` or set `CDK_DISABLE_CLI_TELEMETRY=1`.
- 2c9005f: Reject malformed native declarations instead of dropping them.
- 44c7377: `defaults.strictNamespacePlacement` serves each API namespace only on the compute it is placed on.
- 227a856: `withAuth(fn, cookies, { allowAnonymous: true })` runs `fn` signed out when no cookies are found, instead of throwing a `401`.
- afad513: A plain `allowedOrigins` entry such as `https://app.example.com` now matches exactly, ignoring case.
- 5f55dac: New apps now use the unified `Auth` block.
- 9801a5b: Each deploy stage has its own CDK outputs file.
- 64f7247: `EmailClient.sendBatch()` now takes at most 100 messages per call by default.
- 93d533a: Add `allowPlainHttp`, an explicit opt-out for builders who need a plain-HTTP front door in production.
- adb6077: A production synth fails for a front door that would carry sign-in, session cookies or the origin-verify secret over plain HTTP. To keep such a door, set `allowPlainHttp`.
- fb29c06: Lock the CloudFront door's server origin with a random secret, a regional web ACL and opt-in access logs.
- 40d25ec: Keep credentialed and cookie-setting SSR responses out of the shared edge cache.
- d51b8ee: Add `KnowledgeBase.asAgentTool()`, which returns a search tool for an Agent's `tools` callback.
- 6d3077e: `KVStore` is the only key-value block: `DistributedTable` is folded in. A store of release 0.4.0 or earlier needs `LegacyKVStore`. See "Upgrade from release 0.4.0 or earlier" in the `bb-kv-store` README.
- e1e4844: Tasks run as package scripts (`npm run dev`, `npm run deploy` and the others) instead of the `cdk-blocks` executable. Run `npm run migrate` to update an older app.
- 2095f31: `ctx.request.url.pathname` no longer includes the API Gateway stage when deployed.
- 42b84b2: Add `getChannel(namespace, channel, { scope: 'exact' })` and validate channel names.
- eb60b04: Bind channel handles to the signed-in user, re-check subscriptions on ping, and add `revokeAccess()`.
- 8894669: The `telemetry` app task is gone.
- 58817b0: Service-principal trust policies get `aws:SourceAccount` and `aws:SourceArn` conditions, and the synth checks for them.

### Since 1.0.0-rc.2

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.2

### Patch Changes

- 0b422ee: The docs correct the API Gateway throttling defaults and separate a WAF on the gateway stage from one on the Hosting distribution. `MIGRATING-FROM-SCRIPTS.md` lists what `npm run migrate` rewrites, keeps, and deletes.

## 1.0.0-rc.1

### Minor Changes

- c42ba42: **Breaking: the hidden `.blocks/` folder is now `.cdk-blocks/`, and local data moves from `.bb-data/` to `.cdk-blocks/local/data/`.**

  To upgrade:

  1. Run `mkdir -p .cdk-blocks && git mv .blocks/config.json .cdk-blocks/config.json`, then delete the empty `.blocks/` folder.
  2. In your tsconfig `include`, change `.blocks/**/*.d.ts` to `.cdk-blocks/**/*.d.ts`.
  3. Run `npm run typegen` and commit `.cdk-blocks/hosting-values.d.ts`.

  Local data is copied to the new location the first time each block opens its store. Pull request #1607 has the full notes.

### Patch Changes

- d380931: `createChat` and `useChat` no longer show the previous turn's answer as the new one when the chat reconnects before a turn has streamed any text. The client keeps waiting for the turn's own chunks.
- 3081521: The deployed Lambda handler reads the `x-blocks-user-agent` request header in any letter case. Before, a client that sent the header in another casing over HTTP/1.1 lost its `client/<lang>/<version>` attribution.
- e529b00: `asRole()` works after the first deploy of a cluster that `Database` provisions, and a migration can grant a role to the app role. Write the app role as `${app_role}`, for example `GRANT authenticated TO ${app_role} WITH INHERIT FALSE, SET TRUE;`.
- e529b00: A migration on a local `aurora` cluster can run `CREATE EXTENSION` for the contrib extensions that PGlite ships and Aurora PostgreSQL supports, such as `citext`, `pgcrypto`, and `pg_trgm`. An extension that PGlite does not ship, such as `vector`, still fails locally.
- 6b1086b: The `Agent` and `KnowledgeBase` READMEs are corrected and reorganized. Model presets and Bedrock access for `Agent` moved to `MODELS.md`, which ships in the package.
- 6ae587a: The READMEs document `Auth` setup, options, and error handling, and the `auth-common` README lists the auth error names. They note that sessions default to 30 days and that users sign in again after migrating from `AuthCognito`.
- 8fbbeca: The hosting docs cover front-door compatibility, hosting options, and synth errors, and the package ships the custom front-door guide. The pipeline quick start uses `Pipeline.create()` and documents the pipeline options and their defaults.
- e529b00: A sandbox table that the index manager recreates keeps its encryption key, TTL, tags, point-in-time recovery, stream, and table class, and a `protection: 'locked'` table is no longer deleted. A key from `KVStore.fromKmsKey()` must allow the index manager's role in its key policy.
- 23692f1: Every CLI command sends one usage event, and the CDK CLI telemetry opt-out still turns all of it off. `generate types --watch` stops cleanly on Ctrl-C or SIGTERM.
- e529b00: Client code can import the block error constants, `isBlocksError`, and `ApiError` from `aws-cdk-blocks`, which also exports `RealtimeErrors`. The Building Block classes and `sql` are still server-only, so browser code uses `import type` for their types.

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

- be8864c: **Breaking: `getConversation()`, `getPendingInterrupts()`, and `getChannel()` require the caller's `userId`, and `stream()` and `resume()` reject a conversation that user does not own.**

  To upgrade:

  1. Change `getPendingInterrupts(id)` to `getPendingInterrupts(id, { userId })`.
  2. Change `getConversation(id)` to `getConversation(id, { userId })`.
  3. Change `getChannel(channelId)` to `getChannel(channelId, { userId })`.
  4. Create each conversation with `createConversationId()` before you pass its `conversationId` to `stream()`.
  5. On AWS, pass a `conversationId` instead of reusing a `channelId` to keep memory across turns.
  6. Reload chat sessions that were open across the upgrade.

  Take the `userId` from the authenticated session, never from a request parameter.

- c4e4e67: **Breaking: an `inferenceOnly` agent keys each session by the `userId` together with the `conversationId`, and requires `options.userId`.**

  To upgrade:

  1. Pass the authenticated user's id as `options.userId` to `stream()`, `resume()`, and `getChannel()`, which throw `AgentErrors.InvalidUsage` without one.
  2. To key sessions by the `conversationId` alone, as before, set `sessionScope: 'shared'`, but only if callers can't choose the `conversationId` or `channelId`.

  Sessions previously keyed by the bare `conversationId` are no longer resumed, and with `'shared'` an agent cannot use `resume()` or tools that set `needsApproval` or `interrupt`.

- 5f55dac: Adds `createAuthClient()` in the new `@aws-cdk-blocks/bb-auth/browser-client` entry, for a web frontend served from another origin than its API. It replaces `AuthOIDC`'s `getClient()` browser client, and the README section "Frontend on a different origin" lists the backend settings.
- 5f55dac: Adds `users.caseSensitive`, `allowBearerAuth: { clientIds }`, and `user.federatedIdentity`, so `Auth` can share its user pool with a frontend that signs in directly against Cognito. The README section "Planning to use Amplify client libraries?" covers them.
- 5f55dac: Adds `AuthErrors`, the shared vocabulary of auth error names, with the `AuthErrorName` type and the `isAuthError()` and `isAuthErrorName()` guards. Match an auth failure by name with `isAuthError(e, AuthErrors.NotAuthenticated)`, on the server and in the browser.

- 5f55dac: **Breaking: `AuthBasic`, `AuthCognito`, and `AuthOIDC` are removed, and `Auth` replaces all three.**

  To upgrade:

  1. From your app's root, run `npx @aws-cdk-blocks/bb-auth migrate --dry-run` to preview the changes.
  2. Run `npx @aws-cdk-blocks/bb-auth migrate` to rewrite the files.
  3. Resolve each `TODO(aws-blocks-auth-migrate)` comment and follow `MIGRATION.md` in `@aws-cdk-blocks/bb-auth`.
  4. Keep every block's id exactly as it is, because changing it replaces the user pool and deletes its users.
  5. If you implement `BlocksAuth` yourself, add `requireRole`, which is now required.

  `AuthBasic` users sign up again, `AuthOIDC` users sign in once more, and a `cognitoFederated()` provider's user pool is replaced. Telemetry in `@aws-cdk-blocks/core` counts `Auth` as an official Building Block, and no longer counts the three removed blocks.

- c95d7c7: Adds `UserAttribute.userWritable` to `Auth`, which you set to `false` to stop end users from writing an attribute, and `admin.updateUserAttributes(username, attributes)`. With `userPool: Auth.fromExisting(…)`, declare a custom attribute in `users.attributes` to keep it user-writable.
- 5f55dac: In `npm run dev`, `getAuthState()` marks social, SAML, and `type: 'oidc'` sign-in actions on the default store with a new optional `AuthAction.unavailable` reason. The `Authenticator` renders those buttons disabled, and API clients get a `501` JSON error named `ProviderUnavailableException`.
- 5f55dac: Adds the local-only option `totpVerification: 'rfc6238'`, which makes the local user pool accept only the RFC 6238 code of the user's shared secret instead of any six digits. `totpCodeFor(sharedSecret, time?)` from `aws-cdk-blocks/utils` computes the code an authenticator app would show, for tests.
- 5f55dac: `Auth` takes a block-level `store` and one `providers` map, keyed by provider id and tagged with its `type`. The default `store: 'cognito'` keeps users in a Cognito user pool, and `store: 'builtin'` has no user pool, so your backend verifies each provider itself.
- 5f55dac: A provider's `clientSecret` and Sign in with Apple's `privateKey` accept a string-valued `Secret` as well as an `AppSetting` created with `secret: true`. Create the `Secret` with `generate: true`, then after the first deploy set the real value with `npm run secret` and deploy again.
- 5f55dac: Adds the `email` option to `Auth`, which sends the user pool's email through your own Amazon SES identity and is required for email MFA and `users.preferredChallenge: 'EMAIL_OTP'`. `fromAddress` must be a verified SES identity, and the deploying role needs `iam:CreateServiceLinkedRole`.
- 5f55dac: Adds the Node-only test helpers `getLastAuthCode` and `createTestClient` to `aws-cdk-blocks/utils`. `getLastAuthCode` returns the verification code the local pool sent to a user, and `createTestClient` returns the app's typed clients with a cookie jar of their own.
- 5f55dac: `setAuthState` from `auth.createApi()` takes `setUpTotp`, `verifyTotpSetup`, `getMfaPreference`, and `updateMfaPreference` actions, and the new `MfaSettings` panel from `aws-cdk-blocks/ui` renders them. Native code that matches exhaustively over the `setAuthState` input needs the four new cases.
- 5f55dac: Adds `subscribeAuthState` and `getAuthStateSnapshot`, exported from `aws-cdk-blocks/ui` and `@aws-cdk-blocks/auth-common/ui`. `submitAuthAction` notifies every `onAuthChange` subscriber in this tab and in other tabs, so use it instead of calling `authApi.setAuthState(...)` directly.
- 5f55dac: **Breaking: adds `Auth`, the single authentication Building Block, which replaces `AuthBasic`, `AuthCognito`, and `AuthOIDC`.** Names that `aws-cdk-blocks` exported for the old blocks, such as `stubIdp`, `github`, `PasswordPolicy`, and `SignInResult`, now refer to `Auth`'s versions. See `MIGRATION.md` in `@aws-cdk-blocks/bb-auth` for the per-block steps and the `npx @aws-cdk-blocks/bb-auth migrate` codemod. An `AuthCognito` app that switches to `Auth` with the same block id keeps its user pool, its users, and their sessions.
- 7c1eec5: An app that deployed `DistributedDatabase` or the `@aws-blocks/bb-data` `Database` keeps its database, and `docs/guides/upgrading-older-apps.md` has the steps. Adds `DatabaseCluster.fromExisting({ dataApi: { clusterArn, secretArn, database } })` for an Aurora cluster through the RDS Data API.

- c67048e: **Breaking: `Database` from `@aws-cdk-blocks/bb-database` is the only SQL Building Block, and `@aws-blocks/bb-data`, `@aws-blocks/bb-distributed-data`, and `@aws-blocks/data-common` are removed.**

  To upgrade:

  1. Import `Database`, `DatabaseCluster`, `DatabaseErrors`, and `sql` from `aws-cdk-blocks`.
  2. To keep an old `@aws-blocks/bb-data` cluster, make that line a `LegacyDatabaseCluster` and put a `Database` with a new id on it.
  3. Replace `DistributedDatabase` with a `Database` of the same id, which keeps its cluster.
  4. Replace `Database.fromExisting()` with `DatabaseCluster.fromExisting()`, passed as `cluster`.
  5. Replace `withRLS()` with `asUser()` or `asRole()`, and use `DatabaseDialect` from `@aws-cdk-blocks/bb-database/kysely` for Kysely.
  6. Store the connection string of an existing database with `npm run db -- connect --stage <stage>`, not a `*_DB_URL` or `*_CONNECTION_STRING` environment variable.

  Data is not moved, and `crud()`, `ensureSecrets`, and the `npm run db` commands `pull` and `generate-types` are removed.

- 7c23ab9: **Breaking: `putUrl()` and `createUploadHandle()` always sign a `Content-Type`, which is `application/octet-stream` when you pass no `contentType`.**

  To upgrade:

  1. Pass to `putUrl()` the `contentType` the client will send, or send `Content-Type: application/octet-stream` with the upload.
  2. Pass `contentType: file.type` to `createUploadHandle()` to keep storing the browser's file type.
  3. Allow `Content-Type` in the `allowedHeaders` of your `corsRules`.

  Also adds the `contentLength`, `attachment`, `allowedContentTypes`, and `maxUploadBytes` options, validates keys more strictly, and answers `ValidationFailed` with HTTP 400 instead of 500.

- 684e22d: Without a `frontendCommand`, `npm run dev` and `npm run sandbox` detect `nuxt` and `astro` in the app's dependencies and start their dev servers. If your app starts `nuxt dev` or `astro dev` itself, remove that process or set `"blocks": { "dev": { "frontend": false } }`.
- b2eb306: AWS Blocks app tasks run through package scripts such as `npm run deploy`, and return 0 for success, 1 for failure, 2 for invalid usage, and 130 for interruption. Get the deployment result with `npm run -s deploy -- --output json` or `npm run -s deploy -- --query apiUrl`.
- 792e269: Migration moves recognized generated script wrappers to package tasks, carries generated dev settings into `package.json#blocks.dev`, and keeps customized wrappers. It requires a clean tracked working tree unless forced, and `--dry-run` previews the plan.
- a34c850: `npm run docs` lists the blocks and guides shipped with the installed version of `aws-cdk-blocks`. Run `npm run docs KVStore` for a block README, `npm run docs:api KVStore` for API details, or `npm run docs:search KVStore` to search the installed docs.

- 703238f: **Breaking: the scaffolded backend folder is `cdk-blocks/`, not `aws-blocks/`.**

  To upgrade:

  1. Rename the `aws-blocks/` directory to `cdk-blocks/`.
  2. Change the `"workspaces"` entry that names it.
  3. Change the `"name"` in its `cdk-blocks/package.json` to `cdk-blocks`.
  4. Change every `from 'aws-blocks'` import to import `cdk-blocks`.
  5. Rename an `aws-blocks/migrations` directory or set an explicit migrations path, because `DEFAULT_MIGRATIONS_ROOT` is now `./cdk-blocks/migrations`.

  The reserved URL namespace, such as `/aws-blocks/api` and `/aws-blocks/auth/*`, keeps its path, so deployed routes and OAuth callback URLs keep working.

- 45a05d1: **Breaking: the per-deploy state directory `.blocks-sandbox/` is renamed to `.cdk-blocks-sandbox/`.**

  To upgrade:

  1. Update your own references to the directory, such as a `.gitignore` entry, a `cdk.json` `watch.exclude` entry, a CI step, or a script passing `outputsFile`.
  2. In a scaffolded Next.js app, keep `src/app/.blocks-sandbox/config.json/route.ts` where it is and change the path it reads from `.blocks-sandbox/config.json` to `.cdk-blocks-sandbox/config.json`.
  3. Delete `.blocks-sandbox/` once you no longer need it.

  Your state files are copied to the new directory on the first `npm run dev`, `npm run deploy`, `npm run sandbox`, or `npm run destroy` after upgrading.

- 1de6ea4: **Breaking: the framework's reserved URL prefix is now `/cdk-blocks/`, and the old `/aws-blocks/` prefix stays served as an alias.**

  To upgrade:

  1. If an external identity provider only allows the `/aws-blocks/auth/callback` redirect URI, register `/cdk-blocks/auth/callback` or set `redirects.callbackPath: '/aws-blocks/auth/callback'`.
  2. If a custom front door or an explicit `apiPaths` routes `/aws-blocks/*` by hand, also route `/cdk-blocks/*` or use `cf.apiBehaviors(origins.api)`.
  3. If the app is at the CloudFront cache-behavior quota, 25 by default, free a behavior or raise the quota, because the built-in front door adds one for `/aws-blocks/*`.

  A sandbox `stubIdp()` issuer moves to `/cdk-blocks/auth/idp/<id>`, so its users get a new `userId`.

- 9ebf67a: An `ApiNamespace` can run on a `container` compute, and clients call it as before. A container that serves API namespaces needs a running task, so `scaling.minInstances: 0` fails synth, and `runContainer()` takes the backend module as `runContainer({ backend })`.
- 5f55dac: With the new `ApiNamespace` option `httpErrorStatus: true`, a call that throws an `ApiError` with a 4xx status is answered with that HTTP status instead of 200. `Hosting` then fails synth with `HttpErrorStatusErrorPagesError` if its distribution maps 403 or 404 to a page, so remove those pages.
- 4665f81: Adds `defaults.appIdentity: { id, reportOnly? }`, which tags every resource and IAM role AWS Blocks creates `app=<id>` and checks that derived names start with `<id>-`. It is opt-in, and the core README section "Running many apps in one AWS account" has the full notes.
- 8894669: **Breaking: telemetry follows your CDK CLI telemetry setting, and the AWS Blocks opt-out is removed.** `AWS_BLOCKS_DISABLE_TELEMETRY`, the `cdk-blocks telemetry` command, the `blocks-telemetry` binary, and the `telemetry.enabled` key in `.blocks/config.json` are gone, so if you opted out that way you are opted back in. Opt out with `CDK_DISABLE_CLI_TELEMETRY` set to `1` or `true`, with `cdk cli-telemetry --disable`, or with `cli-telemetry: false` in the `context` of `cdk.json` or `~/.cdk.json`.
- 2c9005f: **Breaking: spec generation exits 1 for a `null` or non-object `aws-blocks` key and for an unrecognized binding field, where it wrote a spec before.** Remove the offending key or field.
- 44c7377: Adds `defaults.strictNamespacePlacement`, which is `false` in both presets. Set `strictNamespacePlacement: true` so each compute serves only the namespaces placed on it, and a call to a namespace placed elsewhere gets a `-32601` "method not found" error.
- 227a856: Adds `withAuth(fn, cookies, { allowAnonymous: true })`, which runs `fn` signed out when no cookies are found instead of throwing a `401`. Responses to requests without cookies can be edge-cached, so check that the anonymous HTML of these pages is safe to cache.
- afad513: Plain origins in `defaults.allowedOrigins`, such as `https://app.example.com`, match exactly, and regex entries must escape `.`. Glob-style entries such as `https://*.example.com` are rejected and fail `cdk synth`, so use `https://[a-z0-9-]+\\.example\\.com` for subdomains.
- 5f55dac: Every template that signs users in uses `Auth` instead of `AuthBasic` or `AuthCognito`, and sign-up confirms the email address with a 6-digit code. The `auth-cognito` template is now `auth`, and the `amplify` overlay's `requireGroup()` is now `requireRole()`.

- 9801a5b: **Breaking: a production deploy writes its CDK outputs to `.cdk-blocks-sandbox/outputs.production.json` instead of `.cdk-blocks-sandbox/outputs.json`.**

  To upgrade:

  1. If a script, a CI step, or a launcher reads `.cdk-blocks-sandbox/outputs.json` for production, read `.cdk-blocks-sandbox/outputs.production.json` instead.
  2. If you call `openConsole({ outputsFile })` directly on an app that deployed production before upgrading, run `npm run sandbox` once or delete the stale file.

  `OUTPUTS_FILE` from `@aws-cdk-blocks/core/scripts` carries both paths.

- 64f7247: `EmailClient.sendBatch()` takes at most 100 messages per call by default and throws `InvalidInputException` for a larger batch, where it took any number before. Split the messages across calls, or set the new `maxBatchSize` option to raise the cap.
- 93d533a: Adds `allowPlainHttp` to the `alb`, `custom`, and stacked doors, an opt-out for a plain-HTTP front door in production. To keep serving plain HTTP in production, add `allowPlainHttp: true` to the door and acknowledge the `@aws-cdk-blocks/hosting:PlainHttpAllowedInProduction` warning.

- adb6077: **Breaking: a production synth fails when a front door would carry sign-in, session cookies, or the router's origin-verify secret over plain HTTP.**

  To upgrade:

  1. For `{ kind: 'alb' }` with an API, add a `certificate` and `features.domain`, or use the CloudFront or stacked door.
  2. For a `{ kind: 'custom', door }` whose URL is `http://`, return an `https://` url.
  3. For `{ kind: 'stacked', edge: 'cloudfront', router: 'alb' }` with an internet-facing router, give the router a `certificate` and `features.router.domain`, or set `internal: true`.

  A sandbox deploy warns as before, and outside a sandbox `Auth` throws `AuthErrors.InsecureTransport` instead of issuing a session over plain HTTP.

- fb29c06: The CloudFront door's server origin requires a random `Referer` value from Secrets Manager, and `waf: { enabled: true }` adds a second, REGIONAL web ACL per stack. To avoid SSR 403s while upgrading, deploy once with `serverOrigin: { acceptLegacyVerifyHeader: true }`, then again without it.

- 40d25ec: **Breaking: hosting no longer edge-caches SSR responses that set cookies, or that answer a request with `Authorization` or a cookie outside the cache key.**

  To upgrade:

  1. To keep a credentialed route cacheable, list its session cookie in `cacheKeyCookies` or `'authorization'` in `cacheKeyHeaders`.
  2. List analytics and consent cookies that never affect the rendered output, such as `_ga`, in `frontDoor.features.cacheGuardIgnoredCookies` to keep pages cacheable for visitors that carry them.

  The SSR cache policy's maximum TTL drops from 1 year to 1 day, so an origin `s-maxage` longer than a day is clamped to a day.

- d51b8ee: Adds `KnowledgeBase.asAgentTool()`, which returns a search tool for an Agent's `tools` callback. A required `filter` callback derives the metadata filter from the per-call tool context, and the tool is marked `untrustedOutput: true`.

- 6d3077e: **Breaking: `KVStore` takes over the data model of `DistributedTable`, and the `@aws-blocks/bb-distributed-table` package is removed.**

  To upgrade:

  1. Replace a `DistributedTable` with `new KVStore(scope, id, { schema, key, indexes, ttl })`, which keeps the table in place.
  2. Change `put(item)` to `put({ pk: item.pk, sk: item.sk }, item)` and `putBatch([item])` to `putBatch([{ key, value: item }])`.
  3. Change `for await (const item of table.query(o))` to `for await (const { value: item } of store.query(o))`.
  4. Change `DistributedTableErrors` to `KVStoreErrors`.
  5. On an existing `KVStore`, drop `ttl: true`, replace `removalPolicy`/`deletionProtection` with `protection`, and replace `ifValueEquals` on an object value with `ifFieldEquals`.
  6. For an existing `KVStore` table, destroy the stack and deploy again in a sandbox, or follow the README section "Upgrade from release 0.4.0 or earlier" for data you must keep.

  A deployed `KVStore` table cannot stay in place because the stored item format changed, and the mock converts local data the first time it loads it.

- e1e4844: **Breaking: the `cdk-blocks` executable is removed, and AWS Blocks tasks run through your app's package manager.**

  To upgrade:

  1. Upgrade `aws-cdk-blocks`.
  2. From the app directory, run `node --input-type=module -e "import 'aws-cdk-blocks/run'" -- migrate --dry-run` and review the plan.
  3. Run the same command without `--dry-run` from a clean Git working tree.
  4. Change by hand the custom wrappers that the migration reports.

  Structured tasks such as `npm run docs KVStore`, `npm run docs:api KVStore`, and `npm run docs:search "partition key"` print text in a terminal and JSON on a pipe or redirect.

- 2095f31: `ctx.request.url.pathname` is the route path in every environment and no longer includes the API Gateway stage when deployed. If you build an absolute link from it while clients call the API Gateway URL directly, add the stage yourself or build the link from your app's configured origin.
- 42b84b2: Adds `getChannel(namespace, channel, { scope: 'exact' })`, whose token authorizes the channel only and none of its sub-channels. `publish()`, `subscribe()`, and `getChannel()` throw `RealtimeErrors.ValidationFailed` for a channel name that is empty or has an empty, `.`, or `..` segment.

- eb60b04: **Breaking: Realtime tokens now carry `iat` and `jti`, and handles issued before the upgrade stop working.**

  To upgrade:

  1. Pass the session's user id, `user.userSub`, as `principal` in `getChannel(namespace, channel, { principal })` for every channel that belongs to a user.
  2. To revoke a user's access, call the new `rt.revokeAccess(principal)`, and make your app's `refresh` endpoint refuse that user too.

  Clients that pass `refresh` recover on their next reconnect, and other clients must call your API method again. Subscriptions are re-checked on every keep-alive ping and at fan-out.

- 8894669: **Breaking: the `telemetry` app task is gone, so `npm run telemetry` fails in a new or migrated app.** Telemetry follows your CDK CLI telemetry setting. Opt out with `CDK_DISABLE_CLI_TELEMETRY` set to `1` or `true`, with `cdk cli-telemetry --disable`, or with `cli-telemetry: false` in the `context` of `cdk.json` or `~/.cdk.json`.
- 58817b0: The IAM roles AWS Blocks creates scope every service-principal trust to the stack's account with `aws:SourceAccount` and `aws:SourceArn`. Synth warns about a role your app creates without them, and "Service-principal trust" in the `@aws-cdk-blocks/core` README shows how to resolve it.

### Patch Changes

- 3d7479a: On reconnect, `createChat` and `useChat` end a turn that failed while the chat was disconnected and pass the recorded error to `onError`. They no longer keep loading for about 11 minutes and then report a timeout.
- 36f3720: The stream no longer sends a `tool-call` chunk, or the `tool-result` chunk that follows, for a tool call that the user denied or that `maxToolIterations` stopped. Conversation history is unchanged.
- d46dfaf: create-blocks-app's Amplify overlay writes `"generateClient": false` in `package.json#blocks.dev`, so `npm run dev` keeps the overlay's own `cdk-blocks/client.js`. `npm run migrate` adds the same setting to an existing Amplify overlay.
- c6a3357: `AppSetting.put()` on AWS enforces the documented 4 KB limit before writing, the same way the local mock does. A non-secret value whose JSON serialization exceeds 4096 UTF-8 bytes throws `AppSettingErrors.ValidationFailed` and is not sent to SSM.
- 5f55dac: Adds two read-only properties to `AppSetting`'s CDK construct at synth time, `parameterName` and `secret`. `parameterName` is the SSM parameter name the setting resolves to, including an explicit `name` or an `AppSetting.fromExisting()` name.
- 5f55dac: `admin.scan` checks its filter before it reaches Cognito's `ListUsers`, in the local pool and on AWS alike. The attribute must be one Cognito can search on, and a value that contains a double quote, a backslash, or a control character is refused with `InvalidParameterException`.
- 5f55dac: `Auth` gives the same error for the same invalid sign-up or attribute update under `npm run dev` and on AWS. On a pool with `emailPassword: { selfSignUp: false }`, `signUp` always fails with `401 NotAuthorizedException`.
- 208115d: Adds `audit: true` to `Auth`, which writes one JSON log line for every session issued, failed sign-in, sign-out, and session revocation. The option is off by default, and records never contain a password, code, token, session id, or error message.
- 5f55dac: The `Authenticator` renders each action as a `<form>`, and its inputs carry `autocomplete` hints. A `<button>` without a `type` inside a field's `render` override submits the action, so give a button that should not submit `type="button"`.
- 5f55dac: On AWS, `Auth` checks user-attribute values itself before it calls Amazon Cognito. A client that sends a value that isn't a string gets `400 InvalidParameterException`, as under `npm run dev`, instead of `500 InternalErrorException`.
- 5f55dac: When synth refuses a change against the user-pool immutability baseline, the error also covers a change that was synthesized but never deployed. It gives the re-baseline command, `BLOCKS_AUTH_REBASELINE=<fullId>`, for that case.
- 5f55dac: `Auth` checks the values of its boolean options at construction, in `npm run dev`, at synth, and in Lambda alike. A non-boolean value such as `emailPassword: { selfSignUp: 0 }` is rejected with an error that names the option and the value it got.
- 5f55dac: A federated sign-in callback honours `error` and `error_description` only when they carry the `state` of the sign-in in progress. Any other callback gets `InvalidStateException`.
- ac4d4a1: `cdk synth` fails when a route of one `Auth` block collides with any other route, with a message naming both blocks and the fix. A single block whose own `redirects.callbackPath` or `redirects.signOutPath` lands on another of its routes fails synth too.
- 5f55dac: The cookie helpers' documentation now names `bb-auth` as their caller and refers to `bb-auth-basic`, `bb-auth-cognito` and `bb-auth-oidc` as the removed blocks they replaced.
- 5f55dac: Auth broadcasts are tagged per API, so `onAuthChange` for one API no longer receives another API's user. `broadcastAuthChange(user, api)` takes an optional `api` to tag a message the same way.
- 5f55dac: The `AuthFieldOverride` reference documentation no longer names `bb-auth-supabase`, a package AWS Blocks does not ship.
- 5f55dac: Federated sign-in callbacks compare the returned `state` and the ID token's `nonce` in constant time. A `state` or `nonce` of the wrong length or encoding is rejected with the usual `InvalidStateException` or `IdpErrorException`.
- 5f55dac: `auth.createApi()` is typed by the block's options, so `setAuthState` takes only the actions the configuration supports and `AuthState.user` has the block's own groups and attributes. Adds types such as `AuthActionInputOf<O>`, `AuthStateUser<O>`, and `AuthUserOf<A>`.
- 2eb62fa: The `hasAuthError` example in the `@aws-cdk-blocks/core` README and JSDoc submits the action with `submitAuthAction` from `aws-cdk-blocks/ui`. A direct `authApi.setAuthState()` call signs the user in but never notifies `onAuthChange` or `AuthenticatedContent`.
- 5f55dac: `Auth` answers 409 `PasskeysNotEnabledException` for a passkey action on a block without `passkeys`, and 409 `MfaNotEnabledException` for an MFA challenge with MFA off. `AuthErrors` in `@aws-cdk-blocks/auth-common` gains `PasskeysNotEnabled` and `MfaNotEnabled`.
- 5f55dac: The `Authenticator` and `AccountMenuBar` show a signed-in user's email address instead of a generated id. `AuthState.user` has an optional `displayName` for display only, so keep keying data on `userId` or `userSub`.
- 5f55dac: Synth warns with `@aws-cdk-blocks/bb-auth:FirstBaselineWithoutPool` when a block's first baseline records no user pool of its own, because that deploy can delete an existing pool and its users. `MIGRATION.md` says to deploy the codemod's output unchanged first and commit the baseline it writes.
- 5f55dac: When account state is hidden, `Auth` logs at `warn` the answers it withholds from the client on `resendSignUpCode`, `resetPassword`, `confirmSignUp`, and `confirmResetPassword`. The marker that lets the PreSignUp trigger skip a second `validateUser` call is signed with its own key.
- 5f55dac: With `emailPassword.revealExistingUsers` off, the default, `confirmSignUp`, `resendSignUpCode`, `resetPassword`, and `confirmResetPassword` give identical answers for an unknown, an unconfirmed, and an already-confirmed user. Set `revealExistingUsers: true` to get the informative errors.
- 5f55dac: `requireAuth().attributes` and `getCurrentUser().attributes` hold the ID token's string claims, so they don't include `updated_at` or `address`. To read either as a string, call `auth.getUserAttributes(context)`.
- 5f55dac: A failed federated sign-in shows the fixed `IdpErrorException` message `The identity provider '<id>' refused the sign-in.` instead of the identity provider's own error text. The provider's text goes to the server log.
- 5f55dac: `bb-auth migrate` moves `@aws-blocks/bb-auth-cognito/ui` imports to `@aws-cdk-blocks/bb-auth/ui` and renames their names to `Auth`'s, such as `cognitoOverrides` to `authOverrides`. It also follows `import * as blocks from 'aws-cdk-blocks'` and merges old imports that end up on the same module.
- 5f55dac: Under `npm run dev`, the local user pool keeps an email or phone unique, as Cognito does. `confirmSignUp`, `admin.createUser`, and `updateUserAttributes` can answer `AliasExistsException` when another account already has the email or phone.
- 5f55dac: Under `npm run dev`, `signUp`, `updateUserAttributes`, and `admin.createUser` check user attributes against your user pool's schema, as Amazon Cognito does. An undeclared attribute fails with `InvalidParameterException`, so declare a custom attribute in `users: { attributes: [{ name: 'team' }] }`.
- 5f55dac: Under `npm run dev`, confirming a sign-up verifies only the contact the code was sent to, as Amazon Cognito does. To verify the other one after sign-in, call `auth.sendUserAttributeVerificationCode(context, 'phone_number')` and `auth.confirmUserAttribute(context, 'phone_number', code)`.
- 5f55dac: `requireAuth().attributes` and `getCurrentUser().attributes` don't include `email_verified` or `phone_number_verified`, locally or on AWS. To check whether a user's email or phone number is verified, call `auth.getUserAttributes(context)`.
- ac4d4a1: `createOidcApi().getClient()` also sends `sessionCookieName`, the name of the session cookie this block's `/exchange` sets. A native client that signs out locally can remove only that block's cookie.
- 5f55dac: `Auth` rejects `emailPassword: false` combined with `passkeys`, `users.deviceTracking`, or `mfa` other than `'off'` when you construct it, in `npm run dev`, at synth, and in Lambda alike. `passkeys` without `users.authFlow: 'USER_AUTH'` is refused the same way.
- 5f55dac: Only the `Auth` block that owns a user pool's PreSignUp trigger answers it, so `validateUser` still runs when another block wraps the pool with `userPool: Auth.fromExisting(…)`. Two `Auth` blocks claiming one user pool's PreSignUp trigger fail `cdk synth`.
- 5f55dac: Adds `auth.protect`, which returns an `ApiNamespace` that is deny by default. It checks the session before any of its `methods` runs, and a signed-out call to a name that isn't a `public` method gets 401 `NotAuthenticatedException`.
- 5f55dac: The `Auth` README has a "Recipes" section of complete, compile-checked snippets for MFA with an authenticator app, roles, the first admin, and social sign-in. `@aws-cdk-blocks/bb-auth` ships its `API.md`.
- 5f55dac: `Auth` rejects options it doesn't recognise, so a misspelled or misplaced setting is never silently ignored. The constructor throws an error that names each unknown option's path and the likely intended one.
- 5f55dac: `relayOrigin()`'s `RelayConfigError` keeps its name when it crosses the wire, so `isBlocksError(e, 'RelayConfigError')` matches on the client. Sign-in failures from an identity provider never carry the provider's raw text.
- 5f55dac: Fixes made to `AuthCognito`, `AuthOIDC`, and `AuthBasic` since their last release ship in `Auth`. `Auth` has no `metrics` option, no per-username sign-in lockout, and no `additionalCallbackUrls` or `additionalLogoutUrls` options, and you import `AuthActionInput` from `aws-cdk-blocks`.
- 5f55dac: After `confirmResetPassword` succeeds, every session the user had is rejected with 401 `NotAuthenticatedException`. `updatePassword` and `auth.admin.setUserPassword` leave other sessions signed in, so call `auth.admin.revokeUserSessions(username)` to end them.
- 5f55dac: `Auth` accepts `redirectPath`, `redirects.postSignInPath`, and `redirects.postSignOutPath` only when the path resolves to your app's origin. The sign-in route answers an unsafe `redirectPath` with `400`, and an unsafe `postSignInPath` or `postSignOutPath` fails at construction.
- 5f55dac: `Auth` decides whether its cookies are `Secure` from deploy configuration, never from a request header. Cookies from `npm run sandbox` keep `Secure` even though the page is on `http://localhost`, and `npm run dev` drops it for its loopback requests.
- 1c7e0dd: Adds `isLocalDevRequest(ctx)` to `@aws-cdk-blocks/auth-common/cookies`, which is `true` only when the process itself is local and the request comes from a loopback origin. On deployed compute a request that sends `Origin: http://localhost` cannot drop `Secure` from the cookie.
- 5f55dac: `Auth` refreshes a session consistently when requests overlap, and a refresh that completes after `signOut()` no longer restores the session. `signOut()` reports the new `AuthErrors.SignOutIncomplete`, a 503 `SignOutIncompleteException`, when it can't delete the session row.
- 5f55dac: `signIn`, `confirmSignIn`, and `autoSignIn` return `SignInResult<O>`, whose `nextStep` carries only the steps the configuration can produce. An `auth.admin` call without `admin` in the options, or an `updateMfaPreference` factor that `mfa.types` leaves out, is a compile error that names its cause.
- 5f55dac: `signIn`, `confirmSignIn`, and `autoSignIn` fail with `InternalErrorException` naming the step when the user pool returns a step the block's options do not enable. In `npm run dev`, the local pool offers only the factors `mfa.types` lists.
- 5f55dac: The `stubIdp()` provider's authorize endpoint accepts only the stub's own `client_id` and a registered `redirect_uri`, and answers anything else with a `400` error page. Its token endpoint redeems an authorization code once, and a second redemption gets `400 invalid_grant`.
- 5f55dac: The `stubIdp()` provider serves an OIDC end-session endpoint at `/cdk-blocks/auth/idp/<id>/logout`. It redirects only to a registered `post_logout_redirect_uri`, and any other URI or an unknown `client_id` gets a `400` error.
- 5f55dac: `stubIdp()` runs in a sandbox deployment as well as in `npm run dev`, and anyone who can reach the sandbox can sign in as any of the stub's users. Restart `npm run sandbox` once after upgrading.
- 5f55dac: `AuthenticatedUser` has an optional `claims` field with the provider's verified claims for users of a `store: 'builtin'` block. Postgres RLS sees the identity provider's raw `sub` as `request.jwt.claims.sub` for those users, as it did with `AuthOIDC`.
- 5f55dac: With `validateUser` set on a pool `Auth` creates, a Cognito PreSignUp trigger runs it for every user Cognito is about to create, including users created outside your app. Cognito waits at most 5 seconds for the trigger, so keep `validateUser` fast.
- 5f55dac: `Auth` synthesizes when you vendorize it with `npm run vendorize -- Auth`. Synth bundles its deploy-time Lambda handlers from the vendorized source with your app's `esbuild`, and tells you to install it if it is missing.
- 5f55dac: Error messages sent to clients carry a fixed message for each error `name`, such as `Invalid parameter` for `InvalidParameterException`, instead of Amazon Cognito's raw text. The error `name`, HTTP status, and `retriable` are not affected, and Cognito's own text is written to the server log.
- 6eaa40c: Bedrock's Anthropic use case details refusal is reported as `AgentErrors.ModelUnavailable` when it arrives as `ResourceNotFoundException`, as it does from `ConverseStream` on a new account. It reached clients as `StreamFailed` before.
- b9ecc99: The README has a new "Password policy" section that covers `emailPassword.passwordPolicy`, each `PasswordPolicy` field and its default, and the `InvalidPasswordException` a client receives.
- 5f55dac: `getSdkIdentifiers(auth)` for an `Auth` block is typed with optional fields. An `Auth` with `store: 'builtin'` has no user pool and registers none of them, so code that reads `userPoolId` must check that it is defined.
- d46dfaf: A closed terminal or pipe no longer ends the CLI of AWS Blocks package tasks while its runner still works. The CLI drops `EPIPE` and `EIO` write errors.
- b2eb306: `npm run config -- remove KEY --help` shows help without removing the key. Deployment confirmations identify the effective credentials and warn when environment credentials override an exported profile.
- b2eb306: Lifecycle tasks validate options and query paths before they run, and keep structured results off stdout on failure. Use `npm run -s deploy -- --query apiUrl` for a clean result.
- b2eb306: Adds `npm run sandbox:preview`, which deploys a hosted preview once and prints its URL. Run `npm run -s sandbox:preview -- --query url` for the recorded URL.
- 184df0b: `npm run dev`, `sandbox`, `deploy`, and `generate client` run the backend with `cdk-blocks/tsconfig.json` when the app has one, so `jsx` or `paths` set there apply. They set `TSX_TSCONFIG_PATH` only when it is not set already.
- b2eb306: On Windows, Ctrl-C in `npm run dev` no longer prints `ps: unknown option -- A`. An installed `@aws-cdk-blocks/core` that does not match `aws-cdk-blocks` fails there with the `cannot load @aws-cdk-blocks/core …, which does not match it` error instead of a raw `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- d46dfaf: A SIGTERM to `npm run dev` waits for its runner's cleanup on procps-ng 3.3.10 too, as on CentOS 7 and Amazon Linux 2.
- a389add: `npm run dev` restarts a dev server that crashes after it started, with a backoff that starts at 500 ms and doubles up to 5 s. After 5 restarts within 60 s, the next crash ends `npm run dev` with exit code 1.
- b2eb306: A SIGTERM to the process group of `npm run dev` or `npm run sandbox` stops it cleanly. The dev server stops its frontend before it exits, so `next dev` or Vite no longer keeps running.
- d46dfaf: `npm run dev:stop` prints the message for a still-bound port on stderr instead of stdout. When another process holds the port, the message names that process, and `--output json` reports it under `stopped[].holders`.
- e098c7a: The JSDoc on each Building Block re-export points at the docs bundled in this package at `docs/<package>/README.md`, instead of a `node_modules` package directory.
- d46dfaf: Migration rewrites `package.json` before it removes unused wrappers, and reports each failed deletion with the wrapper path and error code. After you correct permissions, rerun migration with `--force` to remove leftovers.
- 94d5900: The production settings of `FileBucket` live in a `PRODUCTION.md` next to the block's `README.md`, which links to it. It covers access logging, KMS encryption, Object Lock, scaling, and cost.
- 5938d8b: CLI output names the project AWS CDK Blocks, including `create-blocks-app` progress and help text, the `blocks` CLI, and the first-run telemetry notice. The `.gitignore` section that `create-blocks-app` adds to an existing project is headed `# AWS CDK Blocks`.
- f133ff8: On the `apiFrontDoor: 'cloudfront'` tier, CloudFront routes a `container` API namespace straight to the container's load balancer, so a call can run up to 60 seconds instead of ~29. Those calls skip the gateway's throttling and access logs, and synth warns when the distribution has no web ACL.
- c1fabce: `deploy`, `destroy`, `startSandbox`, `destroySandbox`, and `startDevServer` read `BLOCKS_LOG_LEVEL`, which takes `quiet`, `normal`, `verbose`, or `debug`. `BLOCKS_LOG_STREAM=stderr` moves progress to stderr, so stdout keeps only the results.
- 41968b7: **Breaking: `AWS_BLOCKS_DISABLE_TEMPLATE_METADATA` is renamed to `CDK_BLOCKS_DISABLE_TEMPLATE_METADATA`.** The old name is no longer read, so update any script or CI job that sets it. `AWS_BLOCKS_FRAMEWORK_SINK` is renamed to `CDK_BLOCKS_FRAMEWORK_SINK`, which is internal and needs no action.
- d46dfaf: The dev server, `startSandbox`, `destroySandbox`, `deploy`, and `destroy` keep running when their output pipe or terminal closes, instead of crashing with `write EPIPE` or `write EIO`. Adds the exports `ignoreClosedOutput()` and `CLOSED_OUTPUT_CODES` to `@aws-cdk-blocks/core/scripts`.

- d46dfaf: **Breaking: a deploy no longer writes its AWS `apiUrl` to `.cdk-blocks-sandbox/config.json`, which only a dev server writes.**

  To upgrade:

  1. In scripts that read a deployed URL from `config.json`, read `config.sandbox.json` or `config.production.json`, or run `npm run -s sandbox:deploy -- --query apiUrl`.
  2. Run `npm run dev`, `npm run deploy`, `npm run sandbox:deploy`, or a destroy once, or set `BLOCKS_API_URL`, because the Node.js client refuses a `config.json` that still holds a deployed URL.

  The template e2e tests call the dev server unless you set `TEST_URL` to the URL a deployed app's API is under.

- d46dfaf: `destroy` and `sandbox destroy` stop at once when no AWS Region is set, or when the account or credentials can't be resolved, instead of retrying. Before the credential pre-check, `sandbox destroy` loads `.env.local`, so an `AWS_PROFILE` or `AWS_REGION` set there is the target that gets checked.
- d46dfaf: With `--host <address>` or `BLOCKS_DEV_HOST`, the dev server's banner, `config.json` `apiUrl`, realtime URL, and CORS use that address instead of localhost. Adds the export `devUrlHost(host)`.
- d46dfaf: Adds a `generateClient` setting for the dev server. Set `"generateClient": false` in `package.json#blocks.dev`, or pass `startDevServer({ generateClient: false })`, to keep an existing `cdk-blocks/client.js` instead of regenerating it at every start.
- d46dfaf: Stopping `npm run dev` no longer leaves `.cdk-blocks-sandbox/dev-server.<port>.pid` behind.
- d46dfaf: The dev-server pidfile no longer goes missing for a moment while `tsx watch` restarts the dev server, so `npm run dev:stop` at that moment finds the dev server.
- d46dfaf: The dev server no longer kills other processes that hold its port or frontend port, except a frontend left by this app's previous dev server. When anything else holds the port, it exits with code 1, so stop that process or choose another port with `--port` or `--frontend-port`.
- d46dfaf: A second `npm run dev` of the same app on another port exits 1, and `npm run sandbox` refuses while a dev session of the app runs. Stop the running server with `npm run dev:stop -- --port <port>`.
- d46dfaf: A second `npm run dev` on a port whose dev server already runs, or any failed start, prints the reason and exits with code 1 instead of hanging. When two dev servers start at the same moment on one port, exactly one runs and the other exits.
- d46dfaf: `npm run dev:stop` right after a backend edit stops the dev server. Before, it printed "nothing to stop" and left the server running.
- d46dfaf: `npm run dev:stop` stops a `npm run dev` that is still starting, and a second `npm run dev` on the port is refused at once. Adds the export `@aws-cdk-blocks/core/scripts/dev-pidfile`, and `StopResult.via` can be `cli`.
- d46dfaf: When another process holds the port, `dev stop` names it by pid and command, and `StopResult` has a new `holders` field. A pidfile that `dev stop` can't parse is removed, so `dev stop --all` stops listing its port.
- d46dfaf: A dev server bound to all interfaces with `--host 0.0.0.0` or `::` gives a browser the API at the address it opened the app on. It answers `/.blocks-sandbox/config.json` with the same-origin `apiUrl` `/cdk-blocks/api`.
- 384827f: The `@aws-cdk-blocks/core` README lists what a deployed `/.blocks-sandbox/config.json` holds, which is `apiUrl`, `__blocksBuildId`, and your `backendConfig`. It never holds the account, the stack name, or an ARN.
- 58daa51: The `RpcErrors` metric publishes to the `CDKBlocks` CloudWatch namespace instead of `AWSBlocks`. Update any alarm or dashboard on `AWSBlocks` / `RpcErrors` to `CDKBlocks` / `RpcErrors` after upgrading.
- 6151940: Each failed RPC call on Lambda writes the `CDKBlocks` / `RpcErrors` metric to CloudWatch, with the dimensions `FunctionName` and `StatusClass`. The error message is never written to the metric line.
- d46dfaf: `sandbox destroy` deletes the SSM parameter `/<sandbox stack>-db-url`, where the sandbox deploy stores a `*_DB_URL` or `*_CONNECTION_STRING` from `.env.local`. If SSM refuses the delete, it warns with the `aws ssm delete-parameter` command to run.
- d46dfaf: A failed sandbox deploy suggests destroying the sandbox only when the stack is left `*_FAILED` or `ROLLBACK_COMPLETE`, or its state can't be read. For other causes, the hint says what to do instead, such as to fix a synth error and re-run.
- d46dfaf: `npm run sandbox` and `sandbox deploy` work in a project path that contains a space, a quote, `$`, or `%`.
- 1ec956f: Test temp directories are created with `mkdtempSync`, so two tests that start in the same millisecond no longer share a path.
- 072c3ff: An unrecognized `encryption` value on `KVStore` or `FileBucket` fails the synth instead of emitting an `UnknownEncryption` warning and falling back to the AWS-managed key. If you hit the error, correct the value.
- 184df0b: The Vite templates check the browser and the backend as separate TypeScript projects, so a Node global in `src/` is a type error. To move an older app to this layout, see "Keep Node types out of the frontend" in `docs/guides/upgrading-older-apps.md`.
- 05a88e1: When AWS denies the credential check before `npm run deploy` or `npm run sandbox`, the warning says so and says whether an AWS Organizations policy denied the request. A credential failure message names the profile and the deployment Region.
- 3ae8592: `CronJob` takes the same `compute` and `timeoutSeconds` options as `AsyncJob`. Assign a container `Compute` to run a scheduled job longer than a serverless compute's 15-minute limit.
- f32185c: Adds the `blocks dashboard` command, which starts the Blocks Admin UI for the app on a free loopback port and opens it with a session token. `blocks dashboard doctor` prints a diagnostic report instead, and `@aws-cdk-blocks/admin-ui` is offered for install when the app does not have it.
- f32185c: Every deploy is recorded in `.blocks/deploy-history.jsonl`, with one `IN_PROGRESS` record when it starts and one terminal record with the same id when it ends. A history file that cannot be written never fails the deploy.
- 201e59e: The local dev server handles API and raw-route requests through the same dispatcher as deployed handlers, so cookie and error responses match. Handlers in local dev can read the request cookies, the client user agent, and `ctx.request.signal` through the request context.
- 5f55dac: The local dev server no longer exits on an unhandled promise rejection from request handling. It logs `[unhandled-rejection] <namespace.method>: <error>` with a hint about the missing `await` and keeps serving.
- 9d69412: The docs state that session cookies default to `SameSite=Lax`, that an `inferenceOnly` agent still creates its S3 session bucket, and that `objectLock` can be added to a deployed `FileBucket` as an in-place update.
- d01c34c: The docs state that a conditional KVStore `put` or `delete` is atomic for its item, with no transaction across items. They also cover what `withAuth` detects, the test helpers in `aws-cdk-blocks/utils`, and the dev server's error responses in `TROUBLESHOOTING.md`.
- d01c34c: Adds `docs/IMPORTS.md`, a generated reference that lists each app-facing entry of `aws-cdk-blocks`, where it runs, and every name it exports. For code that runs under the `browser` condition, it says where to import each root value instead.
- 5f55dac: Docs and editor hover text point at `Auth` instead of the removed `AuthBasic`, `AuthCognito`, and `AuthOIDC`. The `aws-cdk-blocks` README adds a "Choosing a sign-in method" table.
- 0ff1e1f: `VPC.md` and `VPC-DESIGN.md` describe the shipped VPC support without PR numbers.
- d01c34c: A new test checks the code samples of every doc shipped in `docs/` against the packages. The bb-auth README's frontend sample matches with `isBlocksError(e, 'NotAuthenticatedException')` from `aws-cdk-blocks/client` instead of importing `AuthErrors` from `aws-cdk-blocks`.
- 450e25f: `EmailClient` warns at synth when `fromAddress` is on a reserved domain that SES can never verify, such as `example.com` or anything under `.test`. The demo template's sender is an `EMAIL_SENDER` constant, which you replace with a verified SES identity before deploying to production.
- e8673cd: The docs and `UnsupportedCompute` errors state that `AsyncJob` and `CronJob` support Lambda and container delivery, while `Realtime` requires default Lambda compute. Omitting container concurrency allows five in-flight deliveries per job per instance, not one per vCPU, and the docs now say so.
- 8fb67ec: Deleting the newest stored version in a local FileBucket makes the next stored version the current body and metadata, or removes the current copies when none remain.
- f643a76: Return HTTP 404 for local presigned downloads of unknown or permanently deleted file versions instead of serving the current file's content.
- c6a59f4: The Next.js adapter accepts `@opennextjs/aws` 4.1.x without the out-of-range warning. An app that doesn't declare `@opennextjs/aws` builds with 4.1.14 instead of 4.0.3, and the build warns for `next` versions below `>=15.5.28 <16 || >=16.4.1`.
- 1e4d08d: The Hosting README states that behind a standalone ALB door with no certificate, `Auth` omits `Secure` from its same-origin session cookie, so the cookie travels in clear text. It recommends a certificate for anything beyond testing.
- e6c989d: `frontDoor: 'none'` always warns at synth with `@aws-cdk-blocks/hosting:PlainHttpFrontDoor`, including for a static site with no backend API. If `'none'` is intended, call `Annotations.of(stack).acknowledgeWarning('@aws-cdk-blocks/hosting:PlainHttpFrontDoor')`.
- 60360c1: `npm run destroy` and `npm run sandbox:destroy` reuse the frontend build output on disk instead of rebuilding. Set `BLOCKS_SKIP_FRONTEND_BUILD=1` to make a deploy reuse it too.

- dd1c554: **Breaking: the shared execution role's overflow managed policies get new logical IDs, `BlocksOverflowPolicy<hash>` instead of `...OverflowPolicyN`, and new generated names.**

  To upgrade:

  1. Update anything keyed on the old logical IDs, such as stack policies or template tests.
  2. If synth fails on the per-role managed policy quota and your account has an increased quota, set the `@aws-cdk-blocks/core:managedPoliciesPerRoleQuota` context, up to 25.
  3. Make a resource depend on the whole role instead of one specific grant, or use a separate role, when CloudFormation reports a circular dependency.

  For an app whose role already overflows, the first deploy after upgrading replaces each overflow policy, and creates the new one before it deletes the old one.

- 8ece10a: Synth also checks that a KMS key policy `Allow` statement for an AWS service principal carries `aws:SourceAccount` or `aws:SourceArn`. A key your app creates gets a warning, which you can acknowledge with the id `@aws-cdk-blocks/core:kmsKeyPolicyWithoutSourceCondition`.
- 287be20: `IngestionFailedException` from `isSynced()` and `waitUntilSynced()` has a fixed message, and Bedrock's `failureReasons` go to the server log and the error's `cause`. If your server code read the reasons from `err.message`, read `failureReasons` from `err.cause` instead, and treat it as optional.
- d1a473f: The `encryption` docstring states that the dedicated KMS key of a `'disposable'` table is scheduled for deletion with the table. Each public `KVStore` method has an `@example`, and the `LegacyKVStore` docs say what the class has.
- 92798e1: `KVStore` rejects calls that DynamoDB rejects, the same way locally and on AWS, with `KVStoreErrors.InvalidQuery` or `KVStoreErrors.ValidationFailed`. Code that matched DynamoDB's `ValidationException` should match the `KVStoreErrors` names instead.
- 92798e1: The local `KVStore` stores and returns copies of items, so changing an object after `put()` no longer changes what the next read returns. Values that DynamoDB can't store, such as an empty `Set`, a `Date`, or `NaN`, fail locally as they do on AWS.
- d8a86ee: The `LambdaCompute` README and design doc describe how the compute reaches an app, its options, and its VPC, CORS, tracing, and dashboard behavior.
- c607deb: Behind a Blocks CloudFront front door, a Lambda handler's `ctx.request.url` is the URL the client called, not the gateway's `execute-api` URL. `getRequestBaseUrl()` is unchanged, and each CloudFront door adds one CloudFront Function to the account.
- 836af43: Adds `LegacyKVStore`, a deprecated class that keeps the table of a `KVStore` from release 0.4.0 or earlier usable while you move its data to a new `KVStore`. The README section "Upgrade from release 0.4.0 or earlier" has the steps.
- 4e92168: On the Lambda functions AWS Blocks runs through `createLambdaHandler`, every `Logger` line carries `awsRequestId`, the invocation's request id. The field is reserved, so your context can't replace it, and block authors can read the id with `currentRequestId()` from `@aws-cdk-blocks/core/bb-utils`.
- c6a3357: Adds a repository check that every Building Block with both a local mock and an AWS runtime entry ships a `parity.test.ts` and calls its shared `validation.ts` from both entries.
- 8a5726c: Test-only change that checks `defaults.permissionsBoundary` coverage for Auth, Compute, ContainerCompute, CronJob, and Dashboard. No runtime or synth behavior changes.
- 8940cfd: Internal test fix for the legacy sandbox directory check. No change to the published package.
- 80ce128: `npm run sandbox` deploys infrastructure changes made while it watches, such as a new `Database` or `Realtime`. The watch passes `--hotswap-fallback`, so a code-only change still hotswaps and any other change runs a full deploy of the stack.
- 5f55dac: The scaffolded `AGENTS.md` says that a method is called as `<exported name>.<method>`, not by the second argument to `new ApiNamespace(…)`.
- 70ea280: `Secret` schema-validation errors no longer include the secret value. `get()` and `put()` throw `SecretErrors.ValidationFailed` with a fixed message, and the original issues stay on the error's non-enumerable `cause` for server-side logging.
- e286b16: The first-run telemetry notice lists what an event can include and never includes, says the collection endpoint receives your IP address, and names the opt-out, which is CDK's. What is collected and when has not changed.
- c00ab16: The first-run telemetry notice and the `aws-cdk-blocks` README say that the collection endpoint does not store your IP address, except in logs of requests that its firewall blocks. Events are kept for up to 1 year, and logs of all requests, blocked or not, for up to 10 years.
- 5f55dac: In the `demo` and `auth` templates, `updateTodo` copies only `completed`, `priority`, and `title` from the request, and new apps key per-user data on `user.userSub`. If you scaffolded an app from either template, make the same change to its `updateTodo`.
- 58980c7: `npm run sandbox:destroy` works on Windows. `sandbox` deploy, synth, and watch also work when the project path contains a space.

## 0.9.0

### Minor Changes

- 0765f84: Adds an optional fourth argument `{ compute }` to `ApiNamespace` that runs the namespace's methods on a `Compute` instead of the app's default compute. Only `serverless` computes can serve API namespaces, and the gateway still caps API calls at about 29 seconds.
- 5572341: Adds an `apiWaf` prop to `BlocksStack` and `BlocksBackend` that puts AWS WAF in front of the backend API, off by default. `{ enabled: true, rateLimit? }` creates a web ACL with a per-IP rate limit, and `{ webAclArn }` attaches a web ACL you already have.
- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- 1076ccc: Synth warns with id `blocks:apigateway:access-logging-disabled` on every durable stack with API Gateway access logging off, including the default `BlocksPresets.production`. With `--strict`, synth fails until you set `accessLogging: true` in the backend's `defaults` or acknowledge the warning.
- 928c48a: `cognitoFederated()` registers the deployed app's callback and sign-out URLs on the Cognito app client. URLs you added to the app client outside of CDK are replaced on the next deploy, so add them through `additionalCallbackUrls` and `additionalLogoutUrls`.

- 4d5ea86: **Breaking: `stubIdp()` providers work only in local development and sandbox deployments, and synth fails when a non-sandbox stack configures one.**

  To upgrade:

  1. Select providers by deployment type with the new `getDeploymentType()`, so that `stubIdp()` is used only for local and sandbox.
  2. Restart `npm run sandbox` once after upgrading, because the stub IdP routes return 404 until its full deploy runs.

- 1d58d60: Bedrock model-access refusals are reported as `AgentErrors.ModelUnavailable` with a message that explains what to do. `complete()` rejects with `ModelUnavailableException` instead of `StreamFailedException` for these failures and for health-check failures.

- 7114399: **Breaking: `Database` reports request errors as named 4xx errors instead of a generic 500 `QueryFailed`.**

  To upgrade:

  1. Where your code matched these failures with `isBlocksError(e, DatabaseErrors.QueryFailed)` or a 500 status, match `DatabaseErrors.PermissionDenied`, `DatabaseErrors.CheckViolation`, `DatabaseErrors.NotNullViolation`, or `DatabaseErrors.ForeignKeyViolation`.
  2. For `withRLS()` on PostgreSQL 16 and later, add `GRANT authenticated TO CURRENT_USER;` and the same for `anon` to your migrations.

  The new errors have the statuses 403, 400, 400, and 409 in that order.

- 92909f8: **Breaking: `withRLS({ userId, role, claims })` no longer lets `claims` override `sub` or `role` in `request.jwt.claims`.** If you relied on `claims.sub` or `claims.role`, pass the value as `userId` or `role`, or put it under a different claim name.
- 33edca2: `@aws-blocks/blocks/ui` re-exports `submitAuthAction`, so a custom auth UI can import it without reaching into `@aws-blocks/auth-common`.
- 48c35f6: Node clients resend a call once when the connection closes before the response headers arrive, which makes delivery at-least-once. Keep state-changing methods idempotent, or pass `retryStaleConnection: false` to `ApiNamespaceClient` or `generateClient` for at-most-once delivery.
- 9a32674: The shared config bucket `BlocksConfigBucket` sets `enforceSSL: true` and `versioned: true`, and every stack gets an additional bucket for its S3 server access logs. S3 can move a versioned bucket only to Suspended, never back to unversioned.
- 4553866: Adds `defaults.permissionsBoundary`, which attaches an IAM permissions boundary to every IAM role AWS Blocks creates. Every synth writes an IAM report to `cdk.out/<stack>.blocks-iam.json`.
- 48c35f6: Synth fails when a renamed or removed Building Block would let CloudFormation delete a stateful resource recorded in a baseline file under `aws-blocks/baselines/<stack>/`. Restore the block's old id or re-baseline with the block's re-baseline variable, and commit the baseline files with your app.
- e68e653: A retained `DistributedTable` keeps its global secondary indexes when you delete the stack or remove the table from the app. Upgrade and deploy a stack first, then delete it or remove a table or its `indexes` in a later deploy.

- 3142985: **Breaking: the deployed `EmailClient` validates addresses before calling SES, and the shared execution role is granted only `ses:SendEmail` and `ses:SendBulkEmail`.**

  To upgrade:

  1. Handle `InvalidInputException` from `send()`, and `failed` results from `sendBatch()`, for addresses that SES accepted but the validator rejects, such as quoted local parts or non-ASCII domains.
  2. If your app calls the SES SDK directly and relied on this block's grant of `ses:SendRawEmail`, `ses:SendTemplatedEmail`, or `ses:SendBulkTemplatedEmail`, grant those actions yourself.

  `sendBatch()` sends a message without `html` as plain text only, as `send()` already does.

- 9c96135: Adds `encryption` and `objectLock` options to `FileBucket`, and `BlocksDefaults.storageAccessLogging` for S3 server access logging on every `FileBucket`. With Object Lock, `putUrl()` and `createUploadHandle()` throw `FileBucketErrors.PresignedUploadUnsupported`, so upload with `put()`.
- ce5dfa9: Adds the `Compute` Building Block, `new Compute(scope, id, { type, ...options })`, where the type is `serverless` or `container`. `AsyncJob({ compute })` runs a job on a container on AWS Fargate, and Blocks provisions one shared VPC per backend for containers.
- 7477b6e: Adds `compute.type: 'web-function'`, which runs the SSR server on AWS Lambda Web Functions behind CloudFront with no API Gateway and no Lambda Web Adapter. Tune it with the `maxConcurrencyPerEnvironment`, `maxEnvironments`, and `rateLimit` fields of `compute.webFunction`.
- dd5e807: `blocks-generate-spec` writes `x-blocks-type-args` for an `oidc/client` result from the provider names the type checker infers. `AuthOIDC.createApi()`'s `getClient()` carries the configured provider names as a string enum, so native clients can generate a provider type.
- 8565ef7: Adds a `compute` option to `Scope`, which places everything created under it on one `Compute`, and to `CronJob`, serverless only. A `CronJob` or `AsyncJob` whose compute belongs to a different backend fails synth with an error naming the compute.
- 3d83cb6: **Breaking: a `Secret` is read-only at runtime by default, so it has no `put()` method and the execution role is not granted `PutSecretValue`.** Pass `allowRuntimeWrite: true` to each secret that your app writes at runtime.
- 82ea78a: A project config can no longer re-enable telemetry that a global config disabled. If you relied on that, re-enable globally with `npx blocks-telemetry --enable --global`.
- f704a68: Adds `StatusMessage` to `@aws-blocks/auth-common/ui`, re-exported from `@aws-blocks/blocks/ui`, a themed status line for loading, success, and error states. `StatusMessage(options?)` returns `{ element, set }`, so you mount `element` and call `set(kind, text)`.

### Patch Changes

- 5dc1d98: An `openai-api` model whose `endpoint` is a Bedrock Mantle URL and has no `apiKey` authenticates with the AWS credentials the agent runs with. `OPENAI_API_KEY` is not used for Mantle endpoints.
- 48c35f6: `Agent` reads and writes its session state under the session bucket's real name, which `FileBucket` shortens when the `fullId` is over 63 characters.
- 763f67e: AuthBasic invalidates a sign-up confirmation or password-reset code after 5 consecutive wrong guesses, and the user must request a fresh one. Every failed guess returns the same `InvalidCodeException`.
- aaa90b6: AuthBasic revokes the session at sign-out, so `requireAuth` rejects a replayed cookie with `AuthBasicErrors.SessionRevoked`. `signOut` throws `AuthBasicErrors.SignOutIncomplete` when the revocation write fails, and the next `cdk deploy` enables DynamoDB TimeToLive on the `codes` store in place.
- 72c8165: Adds the `lockout` option to AuthBasic, which locks an account for `lockoutSeconds` after `maxAttempts` consecutive failed sign-ins within `windowSeconds`. A locked sign-in fails with `AuthBasicErrors.AccountLocked` and status 429, and lockout is off unless you pass the option.
- ee69cd7: The docs say that `corsRules` is required for browser uploads and downloads. Without it, uploads and downloads that work under `npm run dev` fail after you deploy to a sandbox or production stack.
- e15fe58: `TROUBLESHOOTING.md` ships at the package root, so the README link to `./TROUBLESHOOTING.md` works on npm and in `node_modules/@aws-blocks/blocks/`.
- 943d405: Frontend code can import Building Block error constants, such as `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, `LoggingErrors`, and `RealtimeErrors`, to match errors with `isBlocksError`. `CronJobErrors.ScheduleNotSupported` is no longer `undefined` in the browser.
- 50b8c94: `npm run deploy` and `npm run sandbox` check that CDK has been bootstrapped in the target account and Region before they synthesize. If it has not, they stop with the command to run, `npx cdk bootstrap aws://<account-id>/<region> --app=`.
- 943d405: The `cdk` entry of `@aws-blocks/blocks` exports the types that were missing from it, such as `SubscribeOptions`, `RealtimeChannel`, and the `AuthCognito` admin types, so backend code that imports them type-checks.
- a3969b5: A Building Block runtime method called at the top level of a backend module throws `<Class>.<method>() cannot be called during CDK synth` instead of `TypeError: x is not a function`.
- 48c35f6: The `cdk` and `browser` entry points export the names they were missing, so importing them during `cdk synth` or in a browser bundle no longer fails. The `browser` entries add the error constants `AgentErrors`, `AppSettingErrors`, `EmailErrors`, `FileBucketErrors`, and `LoggingErrors`.
- 48c35f6: The Lambda handler routes Cognito user pool trigger events to the Building Block registered for that user pool under `EventSourceMapping.COGNITO_USER_POOL`. It rejects an event for a pool that no block handles.
- 48c35f6: An RPC error response passes a `Set-Cookie` through only when every browser would delete that cookie. A cookie with several `Expires` attributes, or one that is not a strict HTTP date, is no longer treated as a deletion.
- 8c73a24: `packages/core` declares `@aws-sdk/client-dynamodb` and `@aws-sdk/lib-dynamodb` as devDependencies for its tests, with no change for apps.
- 48c35f6: An RPC error response no longer passes through a `Set-Cookie` whose `Max-Age` is malformed but could be read as a positive lifetime, such as `+999` or `999abc`.
- 48c35f6: `Scope.registerLambdaEventHandler()` throws when a handler is already registered for the same event source and identifier, instead of replacing the first one. A misconfigured app, such as two blocks consuming the same queue, gets an error naming the duplicate.
- 54e9443: A method typed from a resolved type keeps its `x-blocks-type-args`. Spec generation no longer fails with `found 0` type args for an arity-1 transferable reached that way.
- 48c35f6: An API error response forwards a `Set-Cookie` only when it has an integer `Max-Age` of `0` or less, or an `Expires` that is an IMF-fixdate at or before now. Values such as `Expires=0` no longer count as a deletion.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 48c35f6: `deploy()` in production mode no longer hangs after the deploy finishes. It no longer loads local mocks, so it does not apply migrations to, or write data into, your local `.bb-data/` database.
- d062eeb: `npm run deploy` and `npm run sandbox` print the deployment target before they deploy, with the credentials, the Region, the account name, and the AWS account plan. Account IDs, ARNs, error text, and plan credits are not printed.
- 48c35f6: `FileBucket` no longer fails `cdk synth` when its derived S3 bucket name is longer than 63 characters. It shortens such a name to the start of the name plus `-` and an 8-character hash, and names that already fit are unchanged.
- 63b154f: The typed RPC client POSTs to `/aws-blocks/api/{namespace}`, and the shared gateway routes each namespace to the compute that hosts it. Deploy the backend before clients built against it, pass the base URL in `ApiNamespaceClientOptions.url`, and make your own proxy forward `/aws-blocks/api/*`.
- 8565ef7: Synth errors for a compute that can't serve API namespaces, or for an export name API Gateway can't route, give the compute's full construct path, for example `MyStack/app/reports/backing`.
- dde6340: Adds the `frontDoor` prop to `Hosting`, which picks CloudFront, an Application Load Balancer, Amazon API Gateway, a stacked door, no door, or your own door built with `defineFrontDoor`. The top-level settings props are deprecated but still supported, so move each to `frontDoor.features.<x>`.
- f8bfab1: With an ISR or SWR route rule that names a folder in `public/`, pages under that folder that render on demand go to the server instead of returning 404. `RouteBehavior` has a new optional `exact` field that keeps a route in its own row of the front door's route table.
- 3ae22e6: The Next.js adapter builds with `@opennextjs/aws@4.0.3` when the app does not declare `@opennextjs/aws`, and warns when the app's `next` version is outside OpenNext's peer range. Run `npm install --save-dev @opennextjs/aws@~4.0.3` to declare it.
- 48c35f6: Scripts that use a local `Database` or `DistributedDatabase` exit when they finish instead of running forever. The local engine shuts down cleanly, so the next start no longer logs `Removed stale postmaster.pid`.
- d366907: Closing a local Database or DistributedData engine before its first query no longer hangs with PGlite 0.5.10.
- 48c35f6: An API method that throws can clear cookies in the same response, and any other cookie set before the throw is still dropped. Multiple `Set-Cookie` values are delivered on API Gateway HTTP API and Function URL events.
- 48c35f6: Every `Set-Cookie` value that an `ApiNamespace` method sets in one response is delivered on AWS. Before, only one cookie reached the browser.
- 72e3259: `npm run sandbox` no longer prints a DEP0190 deprecation warning on Node 24.
- b16e5b6: Every deployable template has an `npm run sandbox:deploy` script that deploys once and exits. In an existing app, pass `deployOnly: process.argv.includes('--deploy-only')` to `startSandbox({ ... })` and add the script `"sandbox:deploy": "tsx aws-blocks/scripts/sandbox.ts --deploy-only"`.
- 48c35f6: `npm run sandbox` telemetry reports which Building Blocks your app uses when telemetry is enabled. The sandbox generates the deployed client before deploying, so an error in the backend surfaces before the deploy.
- 0d4ede3: `bb-kv-store` and `bb-distributed-table` share one internal helper in `@aws-blocks/core` for point-in-time-recovery and encryption resolution. The synth output is unchanged.
- 63b154f: The `@aws-blocks/core` README has a new "Shared API gateway" section, and the `bb-lambda-compute` design notes describe the multi-compute routing.
- b6b8ade: The native-client spec generator reads the `ApiNamespace` handler argument itself, whatever follows it. A namespace with an options object after the handler no longer gets `unknown` types in the Swift, Kotlin, and Dart bindings.
- 48c35f6: Vendorized apps that use `DistributedTable` with an index, `Database` with migrations, or `DistributedDatabase` synthesize instead of failing with `Cannot find asset` or `Cannot find entry file`.

## 0.8.0

### Minor Changes

- ec7eebe: Adds the `Secret` Building Block, `@aws-blocks/bb-secret`, which stores one application secret in AWS Secrets Manager with `get()`, `put()`, `listVersions()`, and `Secret.fromExisting(arn)`. A new secret is empty, so `get()` returns `null` until a value is set, unless you pass `generate: true`.

- 8f725b6: **Breaking: `Database` retains automated backups for 15 days and exports the PostgreSQL engine log to CloudWatch Logs, so existing stacks show a CloudFormation diff.**

  To upgrade:

  1. Review the diff and snapshot before deploying.
  2. To encrypt storage, set the `@aws-blocks/bb-data:encryptStorageByDefault` context flag, as the new `cdk.json` templates do, or pass `storageEncryptionKeyArn`.
  3. On an already-provisioned cluster, first snapshot it, restore it with encryption enabled, then cut over.

  Turning encryption on or off for a deployed cluster replaces it with a new, empty cluster that has no schema.

- 4ae500e: Adds a `dev:stop` npm script to every standalone template, so `npm run dev:stop` stops the local dev server. `@aws-blocks/core/scripts` exports `stopDevServer`, `runStopCli`, `stopMessage`, and the `StopResult` type.
- 6d764f7: `AWS_BLOCKS_DISABLE_TELEMETRY` accepts `true` and `yes` in addition to `1`, case-insensitive and trimmed. If you already export `AWS_BLOCKS_DISABLE_TELEMETRY=true` or `=yes` for another tool, Blocks telemetry is disabled where it was still on before.
- 94a914a: Spec generation rejects a native package's Dart `name` or `library`, or a binding's `export`, that would break codegen, such as `My-Package`, `lib/x.dart`, or `device link`. A Dart `name` of `blocks_runtime` is also rejected.
- cb0ec01: `blocks.spec.json` can carry two top-level OpenRPC extensions, `x-blocks-native-packages` and `x-blocks-native-bindings`, for native codegen. `generateSpec` and `writeSpec` take a new trailing `SpecGenerationOptions`, and invalid metadata throws `NativeCatalogError`.
- 005c095: `blocks-generate-spec` reads the `aws-blocks.native` key in each installed block's `package.json` and emits the `x-blocks-native-packages` and `x-blocks-native-bindings` catalogs. It exits non-zero without writing a file when a block's declarations are invalid.

- 66f4be2: **Breaking: `BlocksStack.handler`, `BlocksBackend.handler`, and `Scope.handler` are removed.**

  To upgrade:

  1. Replace `blocksStack.handler.addEnvironment('KEY', value)` with `registerConfig(blocksStack, 'KEY', value)`.
  2. Replace `resource.grantRead(blocksStack.handler)` with `resource.grantRead(blocksStack.executionRole)`.
  3. Replace `blocksStack.handler.addToRolePolicy(statement)` with `blocksStack.executionRole.addToPrincipalPolicy(statement)`.
  4. In a custom Building Block, replace `this.handler` with `this.executionRole` or `registerConfig(this, …)`.
  5. Replace `handler.addEnvironment('CORS_ALLOWED_ORIGINS', …)` with `defaults: { ...BlocksPresets.production, allowedOrigins: [...] }`.

  A real environment variable of the same name wins over a `registerConfig` entry, where the last `addEnvironment` call won before.

- 122c49c: **Breaking: an opted-out run with `--telemetry-file` writes no identifiers, prints no notice, writes no file, and sends no HTTP.** To capture events without sending them, use `BLOCKS_TELEMETRY_ENDPOINT=http://127.0.0.1:1 <cmd> --telemetry-file=<path>` instead of combining the flag with `AWS_BLOCKS_DISABLE_TELEMETRY`. That run is consented, so it still writes the installation ID and prints the notice.
- 8ca3692: Adds a `ui-theme` design-token layer with a light and dark palette, used by the shared Auth components and the `create-blocks-app` templates. `@aws-blocks/blocks/ui` exports `injectTheme`, `THEME_CSS`, and `THEME_STYLE_ID`, and the new `@aws-blocks/blocks/theme` subpath exports only the token layer.

### Patch Changes

- f8fbc6e: When a deployed `Agent`'s session snapshot cannot be read for a reason other than a missing object, `runAgent` logs the cause's `name`, `httpStatusCode`, and `requestId` at `error` level. The read still fails instead of starting a fresh conversation.
- 59c9dde: The `bb-auth-basic` README shows how to mount the login UI with `Authenticator` and `AuthenticatedContent` from `@aws-blocks/blocks/ui` and gate the app shell behind an authenticated session.
- e682ba7: `LambdaCompute` reports `bbName`/`bbVersion` to `Scope`, so the default compute appears in telemetry like every other Building Block.
- e9241b5: Adds integration tests for the shared REST API gateway wiring through `LambdaCompute`, with no runtime or public API change.
- 3a7eb9e: The `cdk` entry points export the runtime values they were missing, such as `InterruptError` in `@aws-blocks/bb-agent` and `BatchSubmitFailedError` in `@aws-blocks/bb-async-job`. Importing them in a backend file no longer crashes `cdk synth`.
- 78f4396: CORS guidance points at the stack's `defaults.allowedOrigins`. The runtime warning for a disallowed origin says to add it to `defaults.allowedOrigins` instead of setting the `CORS_ALLOWED_ORIGINS` environment variable.
- 440ecce: When the AWS credential check before `npm run deploy` and `npm run sandbox` fails, the message names the profile and the command that fixes its credentials. `@aws-blocks/core` requires AWS SDK for JavaScript clients 3.936.0 or later.
- 92fa27b: Internal refactor that creates named errors through `@aws-blocks/core`'s `blocksError`. No behavior change.
- 023f02c: An internal refactor routes the remaining per-package errors through core's `blocksError`. Two realtime timeout rejections that were unbranded are now wire-safe.
- 5d6656a: Adds the `apiFrontDoor` prop, and `publicApiUrl` on `BlocksStack` and `BlocksBackend` for the URL clients should call. Setting `apiFrontDoor: "cloudfront"` puts a CloudFront distribution in front of the API, and switching tiers changes the API's endpoint domain and signs every user out.
- 8b5ef4a: The hosting SSR `RestApi` sets `cloudWatchRole: false`, so `cdk destroy` no longer leaves an unused IAM role behind. Before you delete a previously retained role by hand, run `aws apigateway get-account` and check that `cloudwatchRoleArn` does not point at it.
- 382dac6: The image-optimization Lambda no longer follows redirects on remote image fetches, so a 3xx fails the image request. If an allowlisted image host serves its images through a redirect, allowlist the final location instead.
- c6d9e49: With `dangerouslyAllowSVG` / `IMAGE_ALLOW_SVG` off, the image-optimization Lambda rejects SVG content with a `415` by checking the image bytes, not the file extension. An SVG served from `/logo` or `/logo.png` no longer passes the gate.
- 8a1a4a9: Test-only change that covers npm's `ci/<vendor>` user-agent token in the shared `isCI()` case table.
- 2be3318: Test-only change. The `bb-knowledge-base` CDK test stub grants through the shared `executionRole` like the Building Block does.
- 38ce80c: `npm run dev` listens on `127.0.0.1` instead of every interface, and the local realtime WebSocket rejects a client-sent `publish` and checks `Origin`. For a container or remote devbox, set `BLOCKS_DEV_HOST=0.0.0.0`, and publish from the server with `Realtime.publish()`.
- fd10117: `cognitoFederated()` no longer fails at `cdk synth` with `CannotFindAsset`. The published `@aws-blocks/bb-auth-oidc` package ships the bundled Lambda at `dist/idp-registration-lambda/index.js` again.
- 03ce866: The local dev server stays alive when a PGlite init failure aborts the migrations that a `Database` or `DistributedDatabase` with `migrationsPath` runs in its constructor. A query after a failed init throws `QueryFailedException`, and the next query runs the migrations again.
- 2da2fd4: A RawRoute whose handler throws an uncaught exception returns a generic `500` with `"Internal error"` instead of the error's raw name and message. A Building Block error or `ApiError` keeps its name and message, and the full error is still logged server-side.
- 30fc4c2: Use `dsql-lint` for local and synth-time Aurora DSQL compatibility checks, allow foreign keys, and refresh the PostgreSQL compatibility guidance.
- 32a4b73: `AuthOIDC` is reported as the parent block of its session store, and `core` adds the `computeScopeFullId` and `buildingBlockParent` exports. In local and other non-Lambda runs the session cookie name changes, for example to `oidc_my-app-auth`, so existing sessions there are signed out once.
- da6d4c7: **Breaking: shared Blocks resources are scoped to the `BlocksStack` or `BlocksBackend` instead of the enclosing `cdk.Stack`.** An app that embeds a `BlocksBackend` inside a customer `cdk.Stack` and uses realtime or cron sees those resources replaced on upgrade. For realtime, the WebSocket API URL changes and the stack output key changes from `RealtimeWsUrl` to `BlocksRealtimeWsUrl<hash>`, so update scripts that read that output by name. Single-`BlocksStack` apps see no resource replacement.
- ec7eebe: The docs recommend `Secret` for any credential that protects a production app, and describe `AppSetting` with `secret: true` as a free, encrypted fallback for a low-value secret.
- f1eb149: `--telemetry-file` keeps every event of a run instead of only the first, appended to the same JSON array. Update anything that asserts the file holds exactly one event.
- 7c19c4f: Adds an opt-in `--wait-live` flag to `npm run deploy`. With it, the deploy prints `BLOCKS_DEPLOYED` only once the new build is served, and exits non-zero if that is not confirmed within `--wait-live-timeout=<seconds>`, default 180.

## 0.7.0

### Minor Changes

- 20be3f0: `KVStore` honors `defaults.pointInTimeRecovery` and defaults to the `aws/dynamodb` KMS key instead of the AWS-owned key, so the next deploy updates tables in place and adds charges. Remove `removalPolicy`, `deletionProtection`, and `ttl` from `fromExisting()` calls, or `cdk synth --strict` fails.

### Patch Changes

- 8da1d1f: Adds `createChat({ transport, api })` and `realtimeTransport(...)`, a client streaming API that keeps the same frontend code across runtimes. The `useChat` client hook is marked `@deprecated`, superseded by `createChat`.
- 773cef2: The Astro adapter accepts an empty or absent `dist/client` for a pure-SSR build instead of throwing `AstroBuildOutputMissingError`. It requires only `dist/server/entry.mjs`.
- ea5f91c: The confirm-signup and confirm-reset forms of `AuthBasic` carry the username in a hidden, prefilled field, so the user no longer retypes it.
- 2e72825: `requireRole` reads group membership live instead of from the `cognito:groups` token claim, so admin group changes take effect without a re-login.
- 4456fd7: The auth READMEs document the full `AuthState` shape returned by `getAuthState()`/`setAuthState()`. `bb-auth-cognito` and `bb-auth-oidc` consumers import the type from `@aws-blocks/auth-common`.
- 39628cb: Each `CORS_ALLOWED_ORIGINS` entry matches the whole origin, so `^https://app\.example\.com` no longer matches `https://app.example.com:8443`. If you relied on prefix matching, append `(:\d+)?` or `.*` to the entry, and set `CORS_HOSTING_ORIGINS` to a raw, unescaped origin.
- d4b32f2: `@aws-blocks/create-block` ships `README.md` and `DESIGN.md` in the published package.
- a649895: A successful `npm run deploy` or `npm run sandbox` prints one stable last line, `BLOCKS_DEPLOYED url=<frontend> api=<backend>`, that a script can grep. For a backend-only app and for `npm run sandbox`, the line omits `url=`.
- 251aed2: On AWS, `get()` returns `null` and `delete()` is a no-op for an unknown `versionId`, as in the mock. `restoreVersion()` throws the new `FileBucketErrors.VersionNotFound`.
- 6b7fe4c: A stack delete completes instead of hanging on the `IsrTagTableSeed` custom resource and failing with `DELETE_FAILED`.
- dae7a86: Synth emits a deprecation warning when a compute resource pins `nodejs18.x` or `nodejs20.x`. Use `nodejs22.x` or `nodejs24.x`, or omit the runtime to use the default.
- 5454763: On AWS, `delete(key, { ifValueEquals: undefined })` no longer fails with a marshalling error, and `delete()` applies both `ifExists` and `ifValueEquals` when both are set. Both cases match the mock.
- a23b8d8: **Breaking: a plain `Error` thrown from an API method reaches the client as a generic `500` with `"Internal error"` instead of its raw message.** To send a specific status, name, and message to the client, throw an `ApiError`, for example `new ApiError("Todo not found", 404, { name: "TodoNotFoundException" })`. Building Block errors keep their name and message on the wire.
- 7b7a59f: The EventBridge Scheduler role's trust policy is limited to schedules in the stack's account and region. Hosting removes a redundant CloudFront `kms:Decrypt` statement from the SSE-KMS key policy.
- 465a002: Telemetry uses ci-info for CI detection, so Taskcluster, Netlify, Vercel, and 40+ other CI providers are identified. It honors `CI=false`.
- e57da06: Report bbName/bbVersion in telemetry.

## 0.6.0

### Minor Changes

- d7312f9: **Breaking: logging, tracing, and the dashboard are driven by each compute, and `Logger` drops its `retention` option and the `LOG_LEVEL` environment variable.**

  To upgrade:

  1. Replace the `retention` option of `LoggingOptions` with the `logRetention` prop on `LambdaCompute`, which falls back to `defaults.logRetention`.
  2. Set the log level with the `level` option of each `Logger`, which defaults to `'info'`, instead of the `LOG_LEVEL` environment variable.
  3. Remove uses of the `LoggerBBRef` and `TracerBBRef` dashboard types.

  Creating any `Tracer` in the app enables X-Ray on every compute, and `DashboardOptions` gains the `logs` and `traces` display toggles.

### Patch Changes

- 7b86b8e: `cognitoFederated()` registers the identity provider with a deploy-time custom resource, so the stack deploys instead of failing at change-set creation. `@aws-blocks/bb-app-setting` exports `SECRETS_BULK_CONSTRUCT_ID`, the construct id of the shared per-stack secret-init custom resource.
- 4342149: `bb-dashboard` declares its `@aws-blocks/bb-lambda-compute` devDependency as `^0.4.0`, with no runtime or API change.
- e2c3c62: `DistributedDatabase` re-issues the DSQL role grant during a deploy that replaces the app's IAM role. Before, every query failed with SQLSTATE `28000` after the role was replaced, as happens when an upgrade of `@aws-blocks/core` moves the app to the shared `BlocksRole`.
- f552ebe: `blocks-generate-spec` keeps the parameter and result schemas of an `ApiNamespace` that is built in a factory, destructured, and then exported, such as `const { api } = new Factory().build()`.
- 9aa0814: `blocks-generate-spec` keeps the schemas of two `ApiNamespace`s apart when they share a method name, such as `widgets.create` and `subscriptions.create`. Before, one overwrote the other in the generated OpenRPC document.
- 81609a8: `KVStore.put` accepts `ifNotExists` and `ifValueEquals` together. The write succeeds when the key is absent or its current value matches.
- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.
- 21443ba: Optimistic-concurrency and conditional-write conflicts reach clients as JSON-RPC error code 409 instead of 500. Code that matches conflicts by name with `isBlocksError` is unaffected, but code that branched on `error.status === 500` now sees `409`.
- acd1628: A RawRoute registered through one copy of `@aws-blocks/core` is dispatched by a duplicate copy instead of silently returning 404. Unmatched routes log a diagnostic, and a duplicate core copy warns once.
- 6496713: Replaces `registerVpcEndpoint` with `registerVpcGatewayEndpoint` and `registerVpcInterfaceEndpoint`, and reduces `BlocksVpcOptions` to `{ network, subnets?, provisionEndpoints? }`.
- bd67438: `stubIdp()` takes an optional `users?: StubUser[]` to declare test users inline. Inline `users` take precedence over `users.json` and the built-in default.
- a47d71c: A duplicate-key violation in `@aws-blocks/bb-data` or `@aws-blocks/bb-distributed-data` reaches clients as JSON-RPC error code 409 instead of 500. If your code checks `error.status === 500` for these conflicts, check for `409` or match by name with `isBlocksError`.
- 0385f7e: `UseChatOptions.api.sendMessage` and `resume` are typed to return `Promise<unknown>` instead of `Promise<void>`, so you can pass a backend method that returns an object without a wrapper.
- daf523a: The `useChat` docs have a React example that holds the instance in a `useRef` and cleans up with `chat.destroy()` on unmount.
- 6496713: `Database` in a bring-your-own VPC places its Aurora cluster in the isolated subnets when the VPC has them, and in `PRIVATE_WITH_EGRESS` subnets otherwise. Synth no longer fails with "no isolated subnet groups in this VPC".
- 6496713: A Building Block passes its VPC requirements to the `BuildingBlockScope` constructor, and Blocks creates one shared VPC when a block declares `requiresVpc: true` and you bring none. `Database` accepts an optional `subnets` placement for its Aurora cluster.
- 6496713: Interface endpoints accept 443 only from the Blocks Lambda SG instead of the whole VPC CIDR. Replaces `VpcRequirements.subnetRole` with `requiresEgress`, and synth fails with a clear error when the runtime's placement has no egress or the VPC lacks a requested subnet tier.
- 6496713: Replaces `VpcRequirements.runtimeSubnet` with `requiresEgress?: boolean`. The SSM interface endpoint is provisioned only when a Building Block needs it, and the S3 gateway endpoint is always provisioned.
- 302090a: The local dev server no longer crashes when a WebSocket client resets its connection during the upgrade.

## 0.5.0

### Minor Changes

- 9111c0c: Adds `maxLlmCalls` and `maxToolIterations` to `AgentConfig`, which cap model and tool calls per turn and both default to `20`. A turn over a cap is cancelled with an `error` chunk, so raise the cap or set it to `false` for agents that need more.

- c45eb92: **Breaking: `BlocksDefaults` gains three required fields, `logRetention`, `throttling`, and `accessLogging`, and the presets now throttle the API stages and replace the shared handler Lambda log group.**

  To upgrade:

  1. Add the three fields to any hand-written literal `BlocksDefaults` object, which is not needed when you spread a `BlocksPresets` preset.
  2. If your app serves above 1000 rps / 2000 burst in production, raise the limit with `defaults: { ...BlocksPresets.production, throttling: { rateLimit, burstLimit } }`.
  3. Delete the old `/aws/lambda/<fn>` log group manually if you want its history gone.

  Sandbox is capped at 200 rps / 400 burst, and Blocks-managed log groups keep events for `ONE_WEEK` in sandbox and `ONE_YEAR` in production.

- 4a830a6: AsyncJob, CronJob, and Realtime attach their resources to a compute resolved at synth, and fail synth with an `UnsupportedCompute` error on anything but a Lambda compute. `@aws-blocks/core` exports `blocksError(name, message)` and `sanitizeConfigKey(id)`.
- f2f186c: The `DeleteOldBuilds` lifecycle rule expires only superseded builds after `buildRetentionDays`, never the build that is currently served. `buildRetentionDays` is now configurable from `@aws-blocks/core`.
- 46b7c89: Adds a `blocks-generate-client` bin to `@aws-blocks/blocks` that generates the local `aws-blocks` package's client entry point. The templates run it as `"prebuild": "blocks-generate-client"`, so a fresh checkout resolves the package and `cdk synth` no longer fails.
- 2cb9d74: **Breaking: `structuredOutput` is removed from `AgentConfig`.** The field never did anything, so delete it from your configuration.

### Patch Changes

- fe0f04a: Removes `jobQueueUrl` from the `Agent` `getSdkIdentifiers` overload, because the field resolved to `undefined` at runtime. The overload returns `conversationsTableName`, `messagesTableName`, `sessionBucketName`, `realtimeWsUrl`, and `realtimeCallbackUrl`.
- 585feea: Document AuthCognito setAuthState error-state semantics, including retriable challenge failures and CodeMismatch handling.
- 64ddd74: An internal refactor makes `finalizeConfigRegistry` grant `s3:GetObject` on the config object to the shared execution role and set `BLOCKS_CONFIG_BUCKET` and `BLOCKS_CONFIG_KEY` on every compute.
- 165093b: `CronJob` validates the schedule and timezone at synth and throws `CronJobErrors.InvalidSchedule` or `CronJobErrors.InvalidTimezone` before any infrastructure is created. The local mock throws the new `CronJobErrors.ScheduleNotSupported` for valid `cron(...)` forms it cannot simulate.
- 8de4a56: The `DistributedTable` mock orders items that share a GSI sort key by the base-table primary key, matching DynamoDB, instead of by insertion order.

## 0.4.0

### Minor Changes

- 08ab129: Adds `pointInTimeRecovery: boolean | { retentionDays: number }` to `BlocksDefaults` and `BlocksPresets`. The preset value is `true` in `production` and `false` in `sandbox`.

### Patch Changes

- 1ff9d03: Adds `kmsKeyArn` to `AppSetting` and `AppSetting.fromExisting` to encrypt a secret with a customer-managed KMS key instead of the default `aws/ssm` key. `kmsKeyArn` is only valid with `secret: true` and must be a non-empty ARN.
- 5798492: `AsyncJob` batches SQS messages with a default `batchSize: 10`, up from `batchSize: 1`, and a new `maxBatchingWindowSeconds` option with a default of 5. Set `batchSize: 1` and `maxBatchingWindowSeconds: 0` to opt out.
- ca8cfb6: `submitBatch` accepts up to 10,000 payloads and splits them into SQS requests, where it rejected more than 10 with `BatchTooLarge` before. A batch that spans several chunks is not atomic, and the `BatchSubmitFailed` error carries `.jobIds` and `.failed[]` so you can retry only the failed indexes.

- f00adb0: **Breaking: the Lambda function and API Gateway move under the default compute, so a redeploy replaces them and the API URL changes.**

  To upgrade:

  1. Before you upgrade, confirm that anything wired to the current API Gateway URL, such as an Amplify Gen2 frontend, can absorb a URL change.
  2. If you call `BlocksStack.create()` or `BlocksBackend.create()` from `@aws-blocks/core` directly, import `BlocksStack` from `@aws-blocks/blocks/cdk` instead, or pass a `defaultComputeFactory` on the props.

  Apps built on `@aws-blocks/blocks` need no code change, and the new `Scope.compute` getter resolves the compute a block runs on.

- de4f209: `KnowledgeBase.retrieve` rejects a fractional or non-finite `maxResults` with `KnowledgeBaseErrors.ValidationError` in both the mock and AWS runtimes, before any search or Bedrock request.
- f00adb0: `LambdaCompute` defaults the function to `arm64` instead of `x86_64`, so the next deploy updates the handler function's architecture in place. There is no per-app override yet, so check any x86-only native dependency that your backend bundles.
- 27346f3: AuthOIDC `requireAuth()` throws `ApiError(401, NotAuthenticatedException)`, so the documented `handle401()` redirect pattern works for a signed-out protected call. Before, the client received a `500`.
- 5bfae0a: `parseRpcRequest` caps a JSON-RPC request body at 10 MiB and returns a `413` error named `PayloadTooLarge`. The local dev server rejects the same oversized body that API Gateway rejects in production.
- 0ac3879: `sandbox` and `deploy` check AWS credentials before the synth and exit with guidance when they are missing, expired, or invalid. A network or service error only warns, and the check is skipped with a warning when no region is set in `AWS_REGION` or `AWS_DEFAULT_REGION`.

## 0.3.1

### Patch Changes

- 448a47c: `@aws-blocks/bb-lambda-compute` gains package metadata and a `prebuild` version script, and depends on `@aws-blocks/core` `^0.2.0` instead of `*`. `@aws-blocks/blocks` depends on `@aws-blocks/bb-lambda-compute` `^0.2.0` instead of `*`.

## 0.3.0

### Minor Changes

- 7b4c62d: **Breaking: `BlocksStack.create` and `BlocksBackend.create` require a `defaults` field.** Pass `defaults: sandboxMode ? BlocksPresets.sandbox : BlocksPresets.production`, which replaces the `RemovalPolicies`/`SandboxDisableDeletionProtection` mixin. A per-block option still wins over `defaults`. The experimental `hardening` prop is removed with its `resolve*` helpers.

### Patch Changes

- 6df9e2d: `bb-data` and `bb-distributed-data` declare the `data-common` TypeScript project reference, so build order comes from the project-reference graph. The published packages are unchanged.
- 3614a09: The handler bundling shims `import.meta.url`, `import.meta.dirname`, and `import.meta.filename`, so `fileURLToPath(import.meta.url)` no longer crashes the deployed Lambda at load. Inside the bundle these resolve to the bundled output location, not your source tree.
- edbf1aa: The ingestion custom resource sets `installLatestAwsSdk: false`, which removes roughly 15-30s of cold start from the provider Lambda. Expect one ingestion job to start on the first deploy after upgrading.
- 5262062: `LambdaCompute` moves into a new package, `@aws-blocks/bb-lambda-compute`. The package is CDK-only and its sole export is internal, so customers cannot instantiate a compute yet.
- bfb9a63: The PGlite init-retry helper in `data-common` retries only on specific WASM-trap signatures, including memory-pressure aborts such as `Aborted(OOM)`. Its four init-retry exports are marked `@internal`.
- e4b1498: `PGliteEngine` and `DsqlMockEngine` retry PGlite's WASM initialization on the intermittent `_pg_initdb` `unreachable` trap, so the dev server recovers instead of crashing.
- 8966cfb: Telemetry reports runs on Render and Taskcluster as `ci:true`, detected from `RENDER` and `TASKCLUSTER_ROOT_URL`.

## 0.2.7

### Patch Changes

- 1e37c67: `@aws-blocks/blocks` ships one docs folder per Building Block under `docs/<block>/` and a Building Block catalog in the package README. The scaffolded `AGENTS.md` tells agents to locate docs with `require.resolve('@aws-blocks/blocks/docs/<block>/README.md')`.

## 0.2.6

### Patch Changes

- 75f5446: Add optional `fallback` parameter to `AuthenticatedContent` for rendering alternative content when the user is not authenticated.
- 2ed4177: Adds stable `data-testid` hooks to the auth UI components, so e2e suites can target the shipped `Authenticator` instead of forking it. CUSTOMIZING-AUTH-UI.md documents the full selector contract.
- 5b2aede: `DistributedTable` reads apply the schema through a new `readValidation` option, whose default `'coerce'` fills defaults and narrows types without dropping data. Pass `readValidation: 'off'` to restore raw reads.
- feb5be4: Re-exports the `auth.admin` types `AdminOptions`, `AdminUser`, `AdminCreateInit`, `GroupAdmin`, `LifecycleAdmin`, `AdminSurface`, `AdminGetterOf`, and `AdminDisabled` from `@aws-blocks/blocks`.
- 9de27dd: `npm run deploy` streams CloudFormation progress to stdout, and a single SIGTERM or any SIGHUP no longer ends a deploy in progress. The `Deployment failed.` banner moved from stderr to stdout, so anything that greps stderr for it no longer matches.
- 58f77dd: The docs cover runtime config resolution, `RawRoute`, server-initiated OIDC sign-in, and error and RPC semantics.
- b83aaba: Adds opt-in TTL to `KVStore` with the `ttl` construct option and `put(key, value, { ttlSeconds })` or `{ expiresAt }`. `AuthCognito` uses it for session records, so your next `cdk deploy` enables TTL on the existing sessions table, and only sessions written after the upgrade expire.
- f583c75: Adds opt-in job status tracking to `AsyncJob`. Pass `trackStatus: true`, which provisions one DynamoDB table with a 24 hour TTL, then read a job's states with `getStatus(jobId)` and `waitUntilComplete(jobId, options?)`.
- 3c56267: `AuthBasic` and `Logger` report `bbName`/`bbVersion` to `Scope`, so telemetry names them like every other Building Block and `totalCount` rises for most applications. Telemetry still names only blocks on the official list, and customer-chosen block names stay counted but unnamed.
- 0491157: `Metrics`, `Tracer`, and `DistributedDatabase` report `bbName` and `bbVersion` to `Scope`, so they appear in telemetry like every other Building Block.

## 0.2.5

### Patch Changes

- 0f3c73c: Migration and mock validation reject `ALTER TABLE DROP COLUMN` locally, including the shorthand `ALTER TABLE t DROP col`, because DSQL does not support it. Before, the error only surfaced on deploy.

## 0.2.4

### Patch Changes

- 09b94b8: The `Database` block's default Aurora PostgreSQL engine version is `16.13` instead of the retired `16.4`, which failed deployments with `Cannot find version 16.4 for aurora-postgresql`. Adds a `postgresVersion` option on `DatabaseOptions` to override the engine version.

## 0.2.3

### Patch Changes

- fc8cfad: Republishes the umbrella `@aws-blocks/blocks` package so its tarball matches the updated APIs it re-exports from `@aws-blocks/core` and `@aws-blocks/bb-agent`, and the synced block docs.

## 0.2.2

### Patch Changes

- d898838: Include synced building block documentation updates.

## 0.2.1

### Patch Changes

- 8de7091: Include synced building block documentation updates.

## 0.2.0

### Minor Changes

- b6fb281: Adds `isSynced()` and `waitUntilSynced()` to KnowledgeBase, which tell whether the data source's most recent ingestion job is complete. `waitUntilSynced()` polls until synced and throws `KnowledgeBaseTimeoutException` on timeout or `IngestionFailedException` on a failed job.

## 0.1.9

Dependency updates only.

## 0.1.8

Dependency updates only.

## 0.1.7

Dependency updates only.

## 0.1.6

### Patch Changes

- 1da34f1: `AuthState` carries an optional `errorName` that `setAuthState()` fills from the thrown `ApiError.name`. Adds the `hasAuthError(state, name)` type guard in `@aws-blocks/core` to branch on the returned state.

## 0.1.5

### Patch Changes

- ba3bf7b: Adds a `DESIGN.md` to each building-block package that describes its architecture, API surface, mock implementation, and key design decisions. It ships on npm alongside `README.md`.

## 0.1.4

### Patch Changes

- 7fd51e0: **Breaking: `SignInResult` has a string `status` of `'signedIn' | 'continueSignIn'`, and `isSignedIn` is removed.** Narrow with `if (result.status === 'signedIn')` instead.

## 0.1.3

### Patch Changes

- 835c425: Documents the `AgentStreamChunk` types and `Message` roles.

## 0.1.2

### Patch Changes

- 7b80811: The `@aws-blocks/blocks` package ships a `docs/` folder with every Building Block README and a generated `index.md`, at `node_modules/@aws-blocks/blocks/docs/`. The AGENTS.md templates of `@aws-blocks/create-blocks-app` point to it.

## 0.1.1

### Patch Changes

- c0558f3: Minor improvements

## 0.1.0

Initial version
