# @aws-cdk-blocks/hosting

## 1.1.0

### Minor Changes

- 1701d64: `Auth` takes `session: { hostPrefix: true }`, which names its session, auto-sign-in and pending sign-in cookies with the `__Host-` prefix (`__Host-auth_<id>`, `__Host-autosignin_<id>`, `__Host-authpending_<id>`) and reads them only under those names. When apps are served at sibling addresses under one registrable domain, a page on one of them can no longer plant a cookie under these names for another. Turning it on signs everyone out once. The prefix needs `Secure`, so in local dev and behind a front door served over plain HTTP the cookies keep their plain names and the block logs a warning once.

  Skew protection takes `hostPrefix: true` (`frontDoor.features.skewProtection`), which names the build-pin cookie `__Host-dpl`, sets it with `Secure`, and reads only that name, so a sibling subdomain can't pin a visitor to an older build. Turning it on drops existing pins once.

  Both are off by default, and nothing changes without them.

- 6e37214: `npm run deploy` and `npm run sandbox` now show the warning that OpenNext doesn't support the app's Next.js version. It was printed as build output, which they hide by default. It is now also a synth warning, `@aws-cdk-blocks/hosting:NextVersionUnsupported`, and a failed OpenNext build names it as the likely cause.

  The check also covers Next.js 16.5, which OpenNext accepts in its peer range but can't build before 4.2.2: the warning names the versions to move to.

  A deploy manifest can carry `warnings` (`{ id, message }`), which `HostingConstruct` adds as synth warnings.

- d0c8db5: `Hosting` and `create-blocks-app` now detect an app that depends on `nitro` (Nitro 3, which current TanStack Start apps use) as `framework: 'nitro'`. Before, it was taken for a single-page app, and synth failed because `dist/` or `index.html` was missing. An app that also declares `next`, `astro` or `@sveltejs/kit` keeps that framework. An app that deploys a static site stays `spa`: one that sets `buildOutputDir` or `customAdapter`, or that has a `dist/index.html` after `buildCommand` has run. In that last case a new synth warning, `@aws-cdk-blocks/core:NitroAppDeployedAsStaticSite`, says that `dist/` is deployed as a static site and that `framework: 'nitro'` deploys the server; `cdk synth --strict` fails on it until the app sets `framework`. When an app without `framework` and `buildCommand` has both `.output/server` and `dist/index.html`, synth fails with `AmbiguousBuildOutputError` and asks for `framework`. When a Nitro or TanStack Start app has no static build where `Hosting` looks for one, the error now says how to deploy its server: add the Nitro plugin if it is missing, set `framework: 'nitro'`, and remove `buildCommand` and `buildOutputDir`. When a Nitro build has no server, the error says how to deploy a static site. An app that declares only `nitro`, has a `dist/` without an `index.html` and has its site in `build/`, `out/` or `public/` now needs `buildOutputDir`.

  The Nitro adapter no longer adds its S3 cache plugin to an app that uses Nitro 3 without Nuxt. The plugin imports `#imports`, which Nitro 3 doesn't have, so an app with `serverDir: './server'` failed to build or its server failed to start. In such an app each server instance keeps what `swr` and `cache` route rules cache in its own memory, unless the app sets Nitro's `cache.driver: 'kv'` with a shared storage, and the build prints a warning naming those routes. Nuxt apps, and Nitro 2 (`nitropack`) apps that don't also declare `nitro`, keep the S3 cache. An app without Nuxt that declares both counts as Nitro 3: if it builds with `nitropack`, it loses the S3 cache until you remove `nitro` from its `package.json`, and the build prints a warning.

  For an app that builds with Nitro 3 and without Nuxt, the front door doesn't apply its `headers`, `cors`, `redirect` and `proxy` rules. An app with a `baseURL` has to set `basePath` on `Hosting`, and synth warns with `@aws-cdk-blocks/core:NitroBaseUrlWithoutBasePath` when it doesn't.

- dc0b734: Next.js 16.5 and OpenNext 4.3.1 work with the Next.js adapter. The verified range is now `@opennextjs/aws` `>=3.10.0 <3.11.0 || >=4.0.0 <4.4.0`.

  - An app that doesn't declare `@opennextjs/aws` builds with 4.3.1 on Next.js 16.5.2 or later and 15.5.31 or later, and with 4.3.0 on older versions (it was 4.1.14). An app that declares a version keeps it.
  - New synth warning `@aws-cdk-blocks/hosting:OpenNextSecurityAdvisory` when the OpenNext version that builds the app is in the affected range of a security advisory OpenNext has published. It names the versions to move to: OpenNext 4.3.1 or later with Next.js 16.5.2 or later, or 15.5.31 or later on 15.x.
  - A route with `runtime = 'edge'` answers on Next.js 16.5, and one that uses `after()` answers on every version in the verified range when its function uses OpenNext's `aws-lambda` wrapper, as the generated config does. Before, OpenNext waited for work that only finishes once the response has been read.
  - An image the optimizer rejects (such as an SVG) or can't find always returns its 4xx status. For some builds it was a 500.

### Patch Changes

- df8b3c0: The hosting README now says that the CloudFront door's alarms notify no one until `monitoring.subscriptions` is set, and that each alarm topic's customer-managed KMS key costs about $1 a month, rising to about $3 after two yearly rotations (a second key outside `us-east-1`), which `monitoring: { enabled: false }` removes. No behavior changes.
- 42eaaa7: The API Gateway CloudWatch Logs role that `defaults.accessLogging` and Hosting's `serverOrigin.accessLogging` create (`BlocksApiGatewayCloudWatchRole`) is now retained when the stack is deleted or access logging is turned off, and so is its `AWS::ApiGateway::Account`. The region's API Gateway account setting is not reset when that resource is deleted, so it used to name a deleted role, and every other API in the region stopped logging until someone fixed the setting by hand. The setting now keeps naming a role that exists. Each destroyed stack leaves one IAM role behind; delete it once no region's `aws apigateway get-account` names it. On an existing stack the update changes only the deletion policy: no resource is replaced and no logical id changes. CloudFormation applies the deployed template's deletion policy, so deploy an existing stack once with access logging still on before you destroy it or turn logging off. `RemovalPolicies.of(stack).destroy()` sets the role back to delete. The retained role keeps `defaults.permissionsBoundary`, and IAM doesn't delete a policy that is still a role's boundary: with access logging on, use a boundary policy owned outside the app, or retain the one the app creates. The report after a failed first deploy no longer lists the role and the `AWS::ApiGateway::Account` among the resources to consider deleting.
- cdac5f3: Astro apps whose `redirects:` table uses route parameters now deploy on every front door. A source that ends in a rest parameter (`'/blog/[...slug]': '/posts/[...slug]'`) becomes a wildcard redirect at the front door, with the matched tail spliced into the destination; every other redirect with a route parameter is left to Astro's router. Before, the parameters reached the ALB and API Gateway doors unchanged and the deploy failed.
- ecc30c6: Astro server builds now route the files copied from `public/` (such as `robots.txt`, favicons and downloads) to the assets bucket, like Nuxt and SvelteKit builds already do. Every front door serves them as static files instead of sending them to the Astro server, so the stacked door's CloudFront edge caches them and they skip the ALB router's 1 MB response limit. A `public/` folder is routed as a whole only when no page can render under it: no same-named page or folder in `src/pages`, no route an integration injects under it, and no top-level dynamic page. Otherwise it stays with the server. When the stacked door's edge is over its behavior budget, single-file static routes now give way before static prefixes, so hashed bundles such as `/_astro/*` keep their S3 behavior.
- 0f0c781: Preserve unit-test reports by letting AsyncJob and CronJob tests exit naturally and capturing secret and config CLI messages in tests. Runtime behavior is unchanged.
- d3d658b: The Building Block catalog in the `aws-cdk-blocks` README has a new AWS services column. It shows the services each block uses, and says so when a block provisions nothing itself or when its services depend on the configuration.

  Each block README now carries a single `**AWS services:**` line, which the catalog reads. `npm run sync-docs:check` fails when a block has none, and `@aws-cdk-blocks/create-block` scaffolds the line.

- 8fc2801: The npm discovery keyword is now `cdk-blocks`. Every published package carries it in place of `aws-blocks`, so find them with `npm search keywords:cdk-blocks`. If you publish your own Building Block, tag it `cdk-blocks` to be listed with them. `@aws-cdk-blocks/create-block` scaffolds the new keyword, and in every mode, not only outside the monorepo.

  The Building Block catalog in the `aws-cdk-blocks` README lists keywords for every block. They come from the `keywords` of each package's `package.json`, without the `cdk-blocks` tag that every package carries. Before, the catalog read a `**Keywords:**` line in each README, which only `bb-async-job` and `bb-cron-job` had, so the other 19 rows were blank.

  The `bb-async-job` and `bb-cron-job` READMEs no longer have that line. Its terms moved to the `keywords` of each package, so `npm search` finds them too: for example `worker`, `retry` and `batch` for `bb-async-job`, and `schedule`, `periodic` and `recurring` for `bb-cron-job`.

  The README template of `@aws-cdk-blocks/create-block` no longer has a `**Keywords:**` line, and the next steps printed for a block scaffolded in this repository say to add keywords to its `package.json`.

- 0efb3e2: The read of the app configuration at cold start, and `getSecret()` and `getConfig()` in Hosting's server functions, now give up when AWS does not answer: each attempt ends after 5 seconds, with three attempts in total. Before, the 5-second limit only logged a warning and the request kept waiting, usually until the function timed out. An answer that stops half way also ends after 5 seconds of silence; the configuration read does not retry that one. The error names the read that failed and, for a function in a VPC, points to the route to the service. An answer that takes longer than 5 seconds to start, which was accepted before, now counts as a failed attempt.
- e51858a: The design notes that ship with these packages (`DESIGN.md`, and `VPC-DESIGN.md` in `aws-cdk-blocks`) were corrected where they no longer matched the code. Four API doc comments that an earlier change had separated from their declarations are back: `mintChannelToken` and `LOCAL_TOKEN_SECRET` in `@aws-cdk-blocks/bb-realtime`, `assetProxyCoreJs` in `@aws-cdk-blocks/hosting`, and `setupBlocksInfra` in `@aws-cdk-blocks/core`. No behaviour changes.
- bfadca1: The dev server now answers a JSON-RPC call with a 413 `PayloadTooLarge` when its request would exceed Lambda's 6 MB invoke payload limit on a serverless compute, the default (a container namespace keeps the 10 MiB limit), where it used to accept bodies up to 10 MiB that the deployed API Gateway never delivers to the function.
- e810a67: `FileBucket` writes its `corsRules` origins in lower case, the case a browser sends in its `Origin` header. An ALB door's `HostingUrl` keeps the capitals of the load balancer's DNS name, and S3 compares `AllowedOrigin` case-sensitively, so a bucket CORS rule with that URL copied from `HostingUrl`, as the FileBucket README says to, blocked every upload and download from the page. The Hosting README now says the ALB URL keeps its capitals.
- 338b6e6: Next.js image optimization now works behind the API Gateway front doors. The HTTP and REST doors route `/_next/image`, and the `/_next/image/` that apps with `trailingSlash: true` request, to the image function (under the `basePath`, when the app has one), and the REST door hands that function the event format it reads. Before, neither door had a route for it, so every `next/image` request got a 404.
- 896cdab: The ALB and API Gateway doors' asset proxy now answers byte-range requests: a single `Range` (`bytes=0-9`, `bytes=500-`, `bytes=-500`) is read from S3 as that range and answered with `206 Partial Content` and `Content-Range` (never gzipped), and every file response carries `Accept-Ranges: bytes`. A range longer than the door's response limit allows, including a browser's first media request `bytes=0-`, is shortened to what fits (about 704 KiB on ALB, 4.4 MiB on API Gateway; `maxRangeBytes` in `AssetProxyOptions` overrides it) and the client asks for the rest, so video and audio seeking and resumable downloads of static files of any size work behind these doors, as on the CloudFront door. A range no byte of the file satisfies (past the end, `bytes=-0`) is a `416`. Several ranges, a malformed range, or an `If-Range` that names another version of the file get the whole file (`200`).
- 420fadd: A server-rendered Astro 4, 6 or 7 app without an `adapter` can now build: `Hosting` installs an `@astrojs/node` release that fits the installed Astro, and warns when it is outdated or covered by a security advisory. Synth stops with an update command on Astro versions that only outdated or crashing `@astrojs/node` releases support.
- 532439a: A server-rendered Astro app that configures `@astrojs/node` itself (`adapter: node({ mode: 'standalone' })` in `astro.config`) now deploys a server that starts. `Hosting` uploads the build output without the app's `node_modules`, and the build of such an app left its dependencies as imports, so the server function exited at start with `ERR_MODULE_NOT_FOUND` and every path answered 502.

  The Astro adapter keeps your adapter and the rest of your config, and makes the build it runs bundle the app's dependencies into the server output (Vite's `ssr.noExternal: true`, for that build only: `astro dev` and your own `astro build` are unchanged). This also applies to a config without `output: 'server'` whose pages opt out of prerendering.

  An app with any other adapter is built from its config as written, as before. A package listed in `vite.ssr.external` stays an import and isn't uploaded. A package that can't be bundled fails this build, also for a fully prerendered app that configures `@astrojs/node`; the `AstroBuildError` resolution now says so, and that a package only prerendered pages use can go in `vite.ssr.external`.

  Synth now fails instead of deploying a server that can't start in two more cases:

  - `AstroBuildConfigNotAppliedError`: the build exited 0 without using the config the Astro adapter passed with `--config`. With a `build` script, the adapter runs `npm run build -- --config <file>`, which reaches Astro only when that script ends with `astro build`. An app that configures `@astrojs/node` and sets `vite.ssr.noExternal: true` itself is exempt.
  - `AstroNodeMiddlewareModeError`: `astro.config` sets `adapter: node({ mode: 'middleware' })`, whose server entry exports a handler and starts no server. Use `mode: 'standalone'`.

  An app with no `build` script is now built with `npx astro build --config <file>`. Before, the adapter ran `npx astro build -- --config <file>`, and Astro ignores options after `--`, so neither the transparent build nor the bundling took effect on that path.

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

- 753ea44: Docs and two error messages now match what `Hosting` does:

  - On the CloudFront door, `waf: { enabled: true }` deploys only to us-east-1, because AWS WAF creates CLOUDFRONT-scoped web ACLs only there. Synth fails with `WafRegionError` when the stack has a known region outside us-east-1 and region validation isn't skipped; a stack without an `env` region fails at deploy instead. From another region, create the web ACL in a us-east-1 stack and pass its ARN as `waf: { enabled: true, webAclArn }`. The README's settings table and front-door section say so, and `WafRegionError`'s resolution names that option.
  - The `'none'` door needs S3 Block Public Access to allow public bucket policies, at the account level and on the bucket. Without that, the deploy fails at the bucket policy.
  - Next.js middleware runs inside the server function unless a hand-written `open-next.config.ts` sets `middleware: { external: true }`. Only in that case does a door other than CloudFront fail synth with `MiddlewareNeedsCloudFrontDoorError`, whose message, resolution and errors-table row now say so. Behind the API Gateway HTTP API door, middleware runs for the requests the server function handles; `runtime = 'edge'` routes are separate functions it doesn't cover.
  - The core README and the `framework` JSDoc list every framework type and the auto-detection order. `nitro`, `astro` and `sveltekit` were missing, and so was `'spa'` as the type used when there is no `package.json`.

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
- bc155b0: The Next.js adapter no longer prints an `ENOTDIR` stack trace when it looks for the optional `@opennextjs/aws` package and the app has not installed it. The build already continued with the bundled OpenNext version after the expected warning, so only the noisy trace is gone.
- 47f10fb: The Nitro adapter (Nuxt) accepts `nitropack` 2.14 without the out-of-range warning. Nuxt 4.7 requires `nitropack` 2.14, so every app on it was told at each build that its `nitropack` was "outside the version range this adapter was verified against". The adapter's changes to Nitro's `aws-lambda` handler apply to 2.14 as they do to 2.13: the app receives the path, the method and the binary request body of REST API, Application Load Balancer and payload 2.0 events.
- ae0f715: After a deploy, a Nuxt (Nitro) page with an `swr` or `cache` route rule no longer serves the HTML an earlier build cached, whose script files the new build doesn't have, so the page did not become interactive. The server's S3 cache now keeps each build's entries apart, under the build id that names the deployed assets. The cost: every deploy starts with a cold cache, so the first request for each entry renders or computes it again. That includes `defineCachedFunction`, `defineCachedEventHandler` and anything the app writes to `useStorage('cache')`. Entries of earlier builds are deleted after 7 days, as before. `useStorage('cache').clear()` now empties the current build's cache instead of failing with a `TypeError`.
- 7ba29e0: A Nuxt (Nitro) route rule with `isr` and no `swr` or `cache` now prints a warning at build that names the route. Nitro implements `isr` only in its Vercel, Netlify and Zeabur presets, so on AWS such a route was not cached, without a word. Not named: a rule that also sets `prerender: true` (served from S3), the `_payload.json` rule Nuxt adds for a named route, and a route under a broader `swr` or `cache` rule. The warning, and the README, point to `swr: <seconds>`, which caches the page at the edge.
- 8fb715a: A Nuxt / Nitro route rule `'/': { prerender: true }` now serves only the home page and the build's static files from S3. Behind CloudFront and the ALB it sent every path there, so server-rendered pages and API routes returned 404. HTML files at the top of `public/` (`google123.html`) are now served from S3 with or without that rule; behind CloudFront, a file there whose name a browser percent-encodes (`my page.html`) is served from S3 only with it.

  With that rule, a file at the top of `public/` is now found only under the URL a browser sends for its name: link to `/Q&A.pdf`, not `/Q%26A.pdf`. A file with `+` in its name is no longer reachable behind CloudFront; rename it. Behind an ALB, a file there with `?` or `"` in its name now fails the deploy; rename it too.

- 782e346: Nuxt / Nitro `redirect` route rules with a `/**` destination now redirect to the same URL Nitro does: `'/blog/**': { redirect: '/posts/**' }` sends `/blog/a/b` to `/posts/a/b` (it sent `/posts/*a/b`) on every front door. A rule without a status now defaults to 307, as in Nitro, and a rule the door can't reproduce (a destination ending in a single `*`) is left to the Nitro server.
- dc0957f: Behind the ALB and API Gateway front doors, which have no edge cache, synth now warns once per app (`@aws-cdk-blocks/hosting:NoEdgeCache`) when the app's header rules set a `Cache-Control` that asks a shared cache to store the response (`s-maxage` above zero, or `stale-while-revalidate` / `stale-if-error` on a `public` or `s-maxage` response, and neither `private` nor `no-store`; the Nitro adapter emits these for `swr` and `cache.maxAge` route rules). The warning names the routes (the first five, then a count) and points to the CloudFront and stacked doors, which cache at the edge. On these doors no shared cache stores such routes, so each visitor's requests reach the server (the browser's own cache still applies to `max-age`) and the header goes to the browser unchanged. The READMEs now say what caching still happens there per framework (Nitro's server-side cache, Next.js ISR through OpenNext's incremental cache unless `incrementalRegeneration: false`, none for Astro and SvelteKit), and that moving an app from the CloudFront door to one of these doors loses the edge cache.
- 937473c: The Nuxt image function (`@nuxt/image` with IPX) downloads each original from S3 once instead of twice. It read the metadata with a `GetObject` whose body it never consumed, so each image also left an S3 connection open, and a function instance could stop answering after about 50 images. It now reads the metadata with `HeadObject`, which the function's existing permissions cover.
- 285d5bd: The test that checks a missing package lookup stays quiet now watches everything written to stderr, so a stack trace printed in any way fails it. Behaviour is unchanged.
- faac6ba: The `alb` front door and the `apiGateway` front door with `api: 'rest'` now negotiate hybrid post-quantum key exchange (ML-KEM) with the browsers and clients that offer it, at their custom domain. The ALB's HTTPS listener (also the router of the `stacked` door) moves from the `ELBSecurityPolicy-TLS13-1-2-2021-06` policy to `ELBSecurityPolicy-TLS13-1-2-PQ-2025-09`, and the REST API's custom domain moves from `TLS_1_2` to `SecurityPolicy_TLS13_1_2_PQ_2025_09` with endpoint access mode `BASIC`. Each new policy keeps the TLS versions (1.2 and 1.3) and cipher suites of the one it replaces, so clients that don't offer post-quantum key exchange connect as before. The next deployment updates the existing listener and domain name; neither is replaced. Changing an ALB listener's security policy can interrupt connections on a load balancer that is handling a high volume of traffic, so deploy this upgrade in a quiet period.
- da5f1e2: Redirects answered at the front door keep the query string of the request when they stay within the app, on every front door: `/old?code=1` now goes to `/new?code=1`, and a trailing-slash redirect of `/auth/callback?code=abc` goes to `/auth/callback/?code=abc`. Before, the query was lost. When the destination has a query of its own the two are merged, and for a key in both the request's value wins, as in Nitro (both stay when the query is too long to compare; see the README). Redirects to another site (any absolute URL, also one on your own domain) still drop the query, because it can hold a sign-in code; in a custom manifest, `dropQuery: false` sends it. Redirects from the `redirects` table of `astro.config` still drop the query, as Astro does. Behind an ALB, a repeated query key keeps only its last value; an ALB and a REST API send `?flag` as `?flag=`.
- 2e5d5e1: Every API Gateway REST API that Hosting creates now accepts only TLS 1.2 or later on its own `execute-api` endpoint: the server-origin and image-optimizer REST APIs behind the CloudFront door, and the REST API of the `apiGateway` door with `api: 'rest'`. Without a security policy a REST API gets API Gateway's `TLS_1_0` default, which also accepts TLS 1.0 and 1.1, and the `execute-api` hostname stays reachable next to CloudFront or a custom domain. These APIs now use `SecurityPolicy_TLS13_1_2_PQ_2025_09`, the policy the REST door's custom domain already uses (TLS 1.2 and 1.3 with the cipher suites of `TLS_1_2`, preferring hybrid post-quantum key exchange), with the `BASIC` endpoint access mode. On an existing stack each REST API is updated in place and keeps its URL, and its stage gets a new deployment; API Gateway takes about 15 minutes to apply the new policy and keeps serving requests while it does.
- af8ba8e: Add `compute.revalidation.reservedConcurrency` to cap the ISR revalidation worker Lambda. It's opt-in, and the default is still no reservation. A reservation of 2 or more also caps the worker's SQS event source at the same concurrency, so messages beyond it wait in the queue instead of being throttled into the dead-letter queue. The hosting README now has a "Reserved concurrency" section. It lists which hosting Lambdas each option covers, explains the throttling and account-pool trade-off, and names the functions it doesn't apply to (Lambda@Edge, Web Functions, door helpers).
- b9e25f0: A new CloudFront-hosted site now answers `503` while its routes reach the edge, instead of a wrong page. On the first deploy of a site behind the CloudFront door, the distribution starts serving tens of seconds before its route table is written to the KeyValueStore, and the write then takes a few seconds to reach every edge location. Until then the edge router forwarded each request unchanged to the assets bucket: `/` came back `200 application/xml` instead of the site's page, which CloudFront could cache for a day on a static site, and every other page was not found.

  The router now answers `503 Service Unavailable` with `Cache-Control: no-store` and `Retry-After: 5` until the route table is there. That response is never cached, so the site serves normally as soon as the routes arrive. The same applies if the edge can't read the route table.

- 70c6255: `Hosting`: the deploy-time CloudFront invalidation now has `cloudfront:CreateInvalidation` only on the distribution the deploy creates, instead of on `*`. That permission is on the role shared by the stack's AWS SDK custom resources, so before this change any of them could invalidate any distribution in the account. Existing stacks need no change. The next deploy updates the policy.
- 844b04b: `getSecret()` and `getConfig()` now explain why a value can't be read when the calling function has no store locator. The error names the missing locator, says that `secret()` / `config()` in Hosting props reach only Hosting's deployed SSR/server functions (not the AWS CDK Blocks API backend or a sandbox), and points to `.env.local` for local dev and to the `Secret` / `AppSetting` blocks for API code. Before, it told you to add the reference to Hosting props even when it was already there.

  The README's "Read" section now says the same thing about which functions can read the stored value.

- bf4b9f3: The CloudFront door no longer replaces 500 and 503 responses with the built-in "Service Temporarily Unavailable" page for an app with a server, so an API route's JSON error and the framework's own error page reach the client with their status. Two other responses pass through the same way: a 500 that API Gateway answers in front of the server (for example `{"message": "Internal server error"}` when the function is throttled), and a 503 that CloudFront generates itself (a CloudFront Function or Lambda@Edge error), which now carries CloudFront's default error body. The built-in page now answers only 502 and 504: the responses CloudFront generates when the server function fails or times out, and any 502 or 504 body the server sends itself. `errorPages.serverError` still maps 500 to the app's page. The error caching minimum TTL stays 0 for all of these statuses, so a response without caching headers is not cached; one that sets `max-age`, `s-maxage` or `Expires` is cached for that time. The SSR cache guard now also rewrites a credentialed or cookie-setting 500, 502, 503 or 504 that carries such a TTL to `private, no-store` and removes its `Expires`, even when it is already `private`, `no-store` or `no-cache`, because CloudFront ignores those directives on these statuses.
- 42c3725: On the CloudFront door, a deploy no longer serves the new build's server-rendered HTML while the router's route table still names the previous build. The server's code used to go live as soon as CloudFormation updated the Lambda function, a minute or more before the deploy wrote the route table, so the new HTML's hashed scripts returned 404 and the page never hydrated. The server origin's REST API now invokes a `live` alias that points at a published version of the function, and the alias moves to the new version right after the route table is written. CloudFront still takes up to about half a minute to copy the route table to every edge location, and an edge without it can still answer 404 for the new assets in that time. The first deploy after the upgrade adds the alias and still has the earlier ordering once. The Web Function compute and the other doors are unchanged; the README describes their ordering.
- 4bb556b: Serve static HEAD requests on the API Gateway REST door from S3 metadata when the client does not accept gzip. The response keeps the stored Content-Length without fetching the asset or honoring Range. ALB, HTTP API, and HEAD requests that accept gzip retain their existing behavior.
- fb9bc31: A SvelteKit app whose server code imports a package from its `dependencies` (for example `withAuth` from `aws-cdk-blocks/server`) now runs after a deploy. Until now the server function shipped `build/` without `node_modules`, so every server-rendered page failed with `ERR_MODULE_NOT_FOUND` while the deploy reported success. The build now bundles the server's dependencies through a build-only Vite plugin (`ssr.noExternal: true`) that a Node.js preload adds without writing to your project, and synth fails with `SvelteKitUnbundledDependencyError` when the server still needs a module that `build/` can't provide. Optional imports that the code handles failing don't fail synth, and a destroy skips the check.
- 3d41fcd: The Astro, Next.js, Nuxt and SvelteKit adapters now print their progress notes (`🔗 Detected …`, `🚀 Lifted …`, `ℹ️  Astro redirect(s) left …`) on stderr, like their other build messages, instead of stdout.
- d9deb3e: `hosting-typegen` no longer crashes with `Cannot read properties of undefined (reading 'Latest')` when TypeScript 7 is installed. TypeScript 7 replaced the compiler API that typegen uses, so typegen now says so and gives the install command that adds the TypeScript 6 API beside TypeScript 7. When `typescript` is TypeScript 7 or is missing, `hosting-typegen` and `npm run typegen` write nothing and exit 0 instead of 1, so a `predev` hook no longer stops the dev server; with `--check` they still exit 1.
- 8cf0ec8: `waf: { webAclArn }` compiles without `enabled`. A web ACL of your own needed a meaningless `enabled` (ignored when `webAclArn` is set), and without it `frontDoor: { features: { waf: { webAclArn } } }` failed with an error naming the stacked door's settings. The `waf` setting now takes the new `HostingWafSettings`: either `enabled` or `webAclArn`. `HostingWafConfig` is unchanged (`enabled` stays required), and a door built with `defineFrontDoor` still receives `features.waf.enabled` as a boolean (`false` when only `webAclArn` was given). An empty `webAclArn` without `enabled` now fails synth with `InvalidFrontDoorSettingError` instead of attaching no web ACL.
- e18fc25: Fix stack deletes that failed with `The function could not be updated due to a concurrent update operation` (Lambda, status code 409) and had to be run again. CloudFormation deleted the `AWS::Lambda::Permission` resources of one function in parallel. They now depend on each other, so CloudFormation creates and deletes them one at a time. This includes permissions the app grants on a CDK Blocks function in the same stack.

  The backend's REST API and the server and image REST APIs of `Hosting` now use one invoke permission per function instead of two per method. It lets API Gateway invoke the function from any stage, method and path of that one API; before, each permission named one method and path of the deployed stage or of the console's test stage. On the next deploy, CloudFormation creates the new permission before it removes the old ones. It still removes the old ones in parallel, so that first deploy can show `DELETE_FAILED` events with the same 409. CloudFormation tries each delete up to three times. If one still fails, the deploy succeeds and the old statement stays in the function's policy; it allows nothing the new permission doesn't, and `aws lambda remove-permission` removes it.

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
- 8cf1255: The logs of the Lambdas that run custom resources during a deploy now expire. These Lambdas are the provider framework functions for `AppSetting` secrets, `Database` migrations and `KVStore` indexes, plus Hosting's ISR tag-table seed and route-store writer. They used to log to `/aws/lambda/<function>`, which Lambda creates with no retention, so those logs were kept forever. Each one now logs to a log group the stack creates and deletes.

  - `AppSetting`, `Database` and `KVStore`: the retention is `defaults.logRetention`.
  - Hosting's ISR tag-table seed: the retention is `compute.logRetention`, or two weeks by default, the same as the revalidation worker. Its handler moves to the same log group.
  - Hosting's route-store writer: the retention is one month. Its handler moves to the same log group.

  The roles of these Lambdas, and of the handlers they call, now deny `logs:CreateLogGroup`, as `Auth`'s deploy-time Lambdas already did. A log line flushed after the stack has deleted a group can no longer recreate that group, with no retention, outside the stack.

  Upgrading doesn't adopt or delete the `/aws/lambda/<function>` log groups that these Lambdas already created on a deployed stack. Those groups still keep their logs forever and stay behind when the stack is deleted. After upgrading, set a retention on them or delete them. Their names are `/aws/lambda/` followed by the function name, which CloudFormation usually starts with the stack name.

- 30298fe: Removed unused internal code and redundant tests. Behaviour and public API are unchanged.
- 598864b: Removed redundant tests. The starter templates' own tests now wait up to 60 seconds for the dev server to start, so a cold start on a slow machine no longer fails them. Behavior and public API are unchanged.
- 162c766: Reject deployment manifests whose compute placement cannot be honored, instead of silently synthesizing a regional Lambda for a non-edge resource marked as global.
- f9a6e94: Remove test assertions that duplicate what each test already checks about the current behavior. Tests only; no behavior change.
- 98c16a1: Removed source files that nothing imported and that no package export points to. Behaviour and the public API are unchanged.
- d56734c: The stacked door's edge now uses the CloudFront door's security headers. By default that is AWS's managed `SecurityHeadersPolicy`, so a security header the server sets itself (for example `X-Frame-Options: DENY` from middleware) reaches the browser instead of being replaced at the edge. The edge no longer adds a default `Content-Security-Policy`, and its default `Strict-Transport-Security` is the managed policy's (`max-age=31536000`, and a server-set value wins), as on the CloudFront door. To keep a CSP on responses that don't carry one, emit it from the app, or set `features.edge.contentSecurityPolicy` (the edge then sets that CSP and fixed values for the other security headers, which replace the server's). With `features.edge.contentSecurityPolicy` set, the edge gets the same custom policy as the CloudFront door with `contentSecurityPolicy`. The edge also no longer creates its own response headers policy by default, so it uses none of the account's response headers policy quota.
- dcbc505: A SvelteKit 3 project (what `npx sv create` scaffolds) is now refused before any build runs. `Hosting` checks the installed `@sveltejs/kit` before it runs `buildCommand`, and `UnsupportedSvelteKitVersionError` names the SvelteKit 2 versions to pin (`@sveltejs/kit@^2`, `@sveltejs/adapter-node@^5`, `@sveltejs/vite-plugin-svelte@^5`, `vite@^6`). `create-blocks-app .` stops before it writes anything in a SvelteKit 3 project and prints the same versions. The Hosting README now states the supported range: SvelteKit 2 (`>=2.0.0 <3.0.0`). The new `assertFrameworkSupported(framework, projectDir)` from `@aws-cdk-blocks/hosting/adapters` runs these build-free checks.
- fe668e7: `npm run dev` no longer loads the TypeScript compiler on every backend save to look for `secret()` and `config()` calls when the source text shows there are none. An app with a file that contains a backslash, or that has the word `secret` or `config` and imports from a module that exports those functions (such as `aws-cdk-blocks`), is still parsed. The generated types are the same. When no file needs parsing, `npm run typegen`, with or without `--check`, also no longer fails if `typescript` is not installed.
- 4a999ab: Internal helpers that were only used inside their own file are no longer exported from that file. Nothing reachable through a package entry point changed.

## 1.0.0

The first stable release. The changes since 1.0.0-rc.1 are listed below. The notes for every other change since 0.x are under 1.0.0-rc.0 and 1.0.0-rc.1.

### Changes since `@aws-blocks/hosting` 0.x

- The package is now `@aws-cdk-blocks/hosting`. Install it in place of `@aws-blocks/hosting`, and change the import specifiers.
- c42ba42: The hidden `.blocks/` folder is now `.cdk-blocks/`, and local data moves from `.bb-data/` to `.cdk-blocks/local/data/`.
- 703238f: The scaffolded backend folder is `cdk-blocks/` instead of `aws-blocks/`.
- 45a05d1: The per-deploy state directory is now `.cdk-blocks-sandbox/`.
- 1de6ea4: The reserved URL prefix is now `/cdk-blocks/` (`/cdk-blocks/api`, `/cdk-blocks/auth/*` and others). `/aws-blocks/` still works as an alias.
- 4665f81: `defaults.appIdentity` gives each app an identity, so many apps can share one AWS account.
- 93d533a: Add `allowPlainHttp`, an explicit opt-out for builders who need a plain-HTTP front door in production.
- adb6077: A production synth fails for a front door that would carry sign-in, session cookies or the origin-verify secret over plain HTTP. To keep such a door, set `allowPlainHttp`.
- fb29c06: Lock the CloudFront door's server origin with a random secret, a regional web ACL and opt-in access logs.
- 40d25ec: Keep credentialed and cookie-setting SSR responses out of the shared edge cache.
- c1fabce: `secret` and `config` CLIs print help for `--help` and `-h`.

### Since 1.0.0-rc.1

- 63e571c: Use AWS CDK Blocks consistently in starter apps, CLI messages, package metadata, and documentation. Package imports and commands are unchanged.

## 1.0.0-rc.1

### Minor Changes

- c42ba42: **Breaking: the hidden `.blocks/` folder is now `.cdk-blocks/`, and local data moves from `.bb-data/` to `.cdk-blocks/local/data/`.**

  To upgrade:

  1. Run `mkdir -p .cdk-blocks && git mv .blocks/config.json .cdk-blocks/config.json`, then delete the empty `.blocks/` folder.
  2. In your tsconfig `include`, change `.blocks/**/*.d.ts` to `.cdk-blocks/**/*.d.ts`.
  3. Run `npm run typegen` and commit `.cdk-blocks/hosting-values.d.ts`.

  Local data is copied to the new location the first time each block opens its store. Pull request #1607 has the full notes.

### Patch Changes

- 8fbbeca: The hosting docs cover front-door compatibility, hosting options, and synth errors, and the package ships the custom front-door guide. The pipeline quick start uses `Pipeline.create()` and documents the pipeline options and their defaults.
- 23692f1: Every CLI command sends one usage event, and the CDK CLI telemetry opt-out still turns all of it off. `generate types --watch` stops cleanly on Ctrl-C or SIGTERM.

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

- 4665f81: Adds `defaults.appIdentity: { id, reportOnly? }`, which tags every resource and IAM role AWS Blocks creates `app=<id>` and checks that derived names start with `<id>-`. It is opt-in, and the core README section "Running many apps in one AWS account" has the full notes.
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

- c1fabce: `hosting-secret`, `hosting-config`, `runSecretCli`, and `runConfigCli` print usage and exit 0 for `--help` or `-h`, so `remove KEY --help` no longer deletes the value. `runValueCli` takes the new options `interactive: false` and `yes: true`, and a usage problem throws the new `ValueCliUsageError`.

### Patch Changes

- d01c34c: Adds API Extractor reports, `API.md`, for `@aws-cdk-blocks/hosting`, `@aws-cdk-blocks/pipeline`, and `@aws-cdk-blocks/bb-compute`. The block docs folder of `aws-cdk-blocks` ships them next to each package's README.
- 5f55dac: With the new `ApiNamespace` option `httpErrorStatus: true`, a call that throws an `ApiError` with a 4xx status is answered with that HTTP status instead of 200. `Hosting` then fails synth with `HttpErrorStatusErrorPagesError` if its distribution maps 403 or 404 to a page, so remove those pages.
- 0ff1e1f: The Hosting README describes the installed version. It also states that `version`, `partitioning`, and `format` are set through `frontDoor.features.logging` on both `HostingConstruct` and core's `Hosting`.
- f7e28b4: The Astro, Nitro, and SvelteKit adapters and `Hosting`'s `buildCommand` run the app's build without the `cdk` export condition, however it is written, such as `--conditions cdk` or `-C cdk`. A build or `prebuild` script that loads `@aws-cdk-blocks/*` no longer fails during a deploy or destroy.
- 668227b: The CloudFront door serves a server built as a buffered Lambda handler instead of answering 502 on every path. A Nuxt app that leaves `awsLambda.streaming` off works, and Lambda limits a buffered response to 6 MB.
- 1f565bd: The README and the `getSecret()` JSDoc state that local values for `getSecret()` and `getConfig()` go in `.env.local`. The Blocks dev server and sandbox do not load `.env`.
- 52dd5e6: A Next.js image request for a source image that isn't in the assets bucket returns `404 Not Found` instead of `500 Internal server error`. A real server error from the Next.js image optimizer is sent with `Cache-Control: no-store`, so CloudFront no longer caches it for 60 seconds.
- 5f55dac: The Nitro adapter trims trailing slashes from `runtimeConfig.ipx.baseURL` in linear time when it builds the image optimization route.
- c6a59f4: The Next.js adapter accepts `@opennextjs/aws` 4.1.x without the out-of-range warning. An app that doesn't declare `@opennextjs/aws` builds with 4.1.14 instead of 4.0.3, and the build warns for `next` versions below `>=15.5.28 <16 || >=16.4.1`.
- 1e4d08d: The Hosting README states that behind a standalone ALB door with no certificate, `Auth` omits `Secure` from its same-origin session cookie, so the cookie travels in clear text. It recommends a certificate for anything beyond testing.
- 5f55dac: The `PlainHttpFrontDoor` synth warning for a plain-HTTP ALB door refers to `Auth` instead of the removed `AuthBasic`, `AuthCognito`, and `AuthOIDC` blocks.
- e6c989d: `frontDoor: 'none'` always warns at synth with `@aws-cdk-blocks/hosting:PlainHttpFrontDoor`, including for a static site with no backend API. If `'none'` is intended, call `Annotations.of(stack).acknowledgeWarning('@aws-cdk-blocks/hosting:PlainHttpFrontDoor')`.
- b2eb306: An empty `secret list` suggests `set <KEY>` (prompted, or piped with `--value-stdin`), instead of `set <KEY> <value>`, which the secret CLI refuses.
- b2eb306: `secret set` of a key that `secret remove` scheduled for deletion restores the secret and sets the new value instead of failing. For a key that does not exist, `secret remove KEY --force --yes` reports that it was not set.
- 60360c1: `npm run destroy` and `npm run sandbox:destroy` reuse the frontend build output on disk instead of rebuilding. Set `BLOCKS_SKIP_FRONTEND_BUILD=1` to make a deploy reuse it too.
- e3b5949: Ship `dist/constructs/THIRD-PARTY-LICENSES.txt`, which lists the third-party npm packages included in the bundled Lambda handlers, with their license texts.
- 184df0b: `npm run typegen` and the dev server infer schema-typed `config()` and `secret()` types with the tsconfig that compiles each file, starting from `strict: true`. `z.number().nullable()` is inferred as `number | null` when the root `tsconfig.json` only lists project references.
- b2eb306: The hidden value prompt of `hosting-secret set KEY` and `runValueCli` rejects with the new `ValueCliInterruptedError` on Ctrl-C or Ctrl-D instead of never settling. It is written to stderr, so stdout carries only the result.
- b2eb306: The secret and config CLI refuses an unknown option, or an extra argument to `list` or `remove`, with a usage error instead of storing or ignoring it. After `--`, every argument is a positional, so a config value can start with `-`, as in `config set KEY -- -1`.
- b2eb306: The secret and config CLI reports an invalid key, an empty value, and a missing subcommand as `ValueCliUsageError`s, so callers map them to their usage exit code. A missing subcommand says `<label> needs a subcommand: set, list or remove.` instead of `Unknown subcommand undefined`.
- 8ece10a: Synth also checks that a KMS key policy `Allow` statement for an AWS service principal carries `aws:SourceAccount` or `aws:SourceArn`. A key your app creates gets a warning, which you can acknowledge with the id `@aws-cdk-blocks/core:kmsKeyPolicyWithoutSourceCondition`.

- e1e4844: **Breaking: the `cdk-blocks` executable is removed, and AWS Blocks tasks run through your app's package manager.**

  To upgrade:

  1. Upgrade `aws-cdk-blocks`.
  2. From the app directory, run `node --input-type=module -e "import 'aws-cdk-blocks/run'" -- migrate --dry-run` and review the plan.
  3. Run the same command without `--dry-run` from a clean Git working tree.
  4. Change by hand the custom wrappers that the migration reports.

  Structured tasks such as `npm run docs KVStore`, `npm run docs:api KVStore`, and `npm run docs:search "partition key"` print text in a terminal and JSON on a pipe or redirect.

- 58817b0: The IAM roles AWS Blocks creates scope every service-principal trust to the stack's account with `aws:SourceAccount` and `aws:SourceArn`. Synth warns about a role your app creates without them, and "Service-principal trust" in the `@aws-cdk-blocks/core` README shows how to resolve it.

## 0.5.0

### Minor Changes

- dde6340: Adds the `frontDoor` prop to `Hosting`, which picks CloudFront, an Application Load Balancer, Amazon API Gateway, a stacked door, no door, or your own door built with `defineFrontDoor`. The top-level settings props are deprecated but still supported, so move each to `frontDoor.features.<x>`.
- 7477b6e: Adds `compute.type: 'web-function'`, which runs the SSR server on AWS Lambda Web Functions behind CloudFront with no API Gateway and no Lambda Web Adapter. Tune it with the `maxConcurrencyPerEnvironment`, `maxEnvironments`, and `rateLimit` fields of `compute.webFunction`.
- d79a0bd: Preview deploys are faster. `HostingConstruct` takes `inPlaceBuild`, a preview re-deploy passes `--method direct` next to `--hotswap-fallback`, and a Next.js build with `imageOptimization: false` no longer installs `sharp`.
- d79a0bd: Adds `HostingPresets` and four `Hosting` props, `imageOptimization`, `incrementalRegeneration`, `edgeRoutes`, and `buildId`. `HostingPresets.preview` sets all four plus `frontDoor: { kind: 'apiGateway' }`, and a setting the chosen door can't serve fails synth with `UnsupportedHostingSettingError`.
- 6a53068: The API and auth CloudFront behaviors attach a response headers policy, so their responses carry headers such as HSTS and X-Frame-Options from the next synth. `CdnConstruct` and `HostingConstruct` expose the policy as a public `securityHeadersPolicy` field.
- 3b5a419: Adds opt-in CloudFront standard logging v2 for hosting access logs, set with `logging.version: 'v2'`. The default remains `'v1'`, and synth throws `LoggingV2RegionError` in any Region other than us-east-1.
- 48c35f6: **Breaking: `hosting-secret remove --force` and `blocks secret remove --force` need `--yes` or `-y` to confirm, in every stage.** Add `--yes` to scripts that run `remove --force`.

### Patch Changes

- 88747f5: A Building Block's mock entry throws when it is loaded in a deployed environment, so bundle your backend with the `aws-runtime` export condition. `@aws-blocks/core/bb-utils` exports the check as `assertNotMockInDeployedEnv(bbName)`.
- d366907: Updates dependencies in a manual bump dated 2026-10-19.
- 2c73654: The adapter loads `astro.config` under Astro 7, so `redirects`, `trailingSlash`, and image settings are no longer ignored.
- 515089c: A multi-page static site with no 404 page of its own and no `errorPages.notFound` gets the default 404 page, at HTTP 404, behind every front door, not only CloudFront. A bring-your-own door receives it as `DoorInput.app.errorPages.notFound`.
- a02549a: `HostingError` keeps `cause` as a non-enumerable property, so `JSON.stringify` and object spread no longer include the wrapped error. `error.cause` still returns the original error.
- f8bfab1: With an ISR or SWR route rule that names a folder in `public/`, pages under that folder that render on demand go to the server instead of returning 404. `RouteBehavior` has a new optional `exact` field that keeps a route in its own row of the front door's route table.
- 3ae22e6: The Next.js adapter builds with `@opennextjs/aws@4.0.3` when the app does not declare `@opennextjs/aws`, and warns when the app's `next` version is outside OpenNext's peer range. Run `npm install --save-dev @opennextjs/aws@~4.0.3` to declare it.
- c8c26f7: A Next.js deploy no longer fails when its Next.js major passes OpenNext's support window. The Next.js adapter passes `--dangerously-use-unsupported-next-version` to the OpenNext build, so OpenNext prints a warning and continues.
- 3803f19: The image-optimization bundles for Next.js, Astro, and Nuxt install `sharp@^0.35.5` instead of sharp 0.34.x, so redeploy to pick it up. On Astro 4 and 5, a slightly corrupt source image that `/_image` used to render now fails to optimize.
- db15b5e: The API Gateway integration timeout is written to the template as an explicit `TimeoutInMillis: 29000`, with no runtime change. Hosting monitoring warns at synth when an alarm topic has no subscriber.
- c0f6a83: Include the Apache-2.0 `LICENSE` file in the published package.

## 0.4.1

### Patch Changes

- 8b5ef4a: The hosting SSR `RestApi` sets `cloudWatchRole: false`, so `cdk destroy` no longer leaves an unused IAM role behind. Before you delete a previously retained role by hand, run `aws apigateway get-account` and check that `cloudwatchRoleArn` does not point at it.
- 382dac6: The image-optimization Lambda no longer follows redirects on remote image fetches, so a 3xx fails the image request. If an allowlisted image host serves its images through a redirect, allowlist the final location instead.
- c6d9e49: With `dangerouslyAllowSVG` / `IMAGE_ALLOW_SVG` off, the image-optimization Lambda rejects SVG content with a `415` by checking the image bytes, not the file extension. An SVG served from `/logo` or `/logo.png` no longer passes the gate.
- 7c19c4f: Adds an opt-in `--wait-live` flag to `npm run deploy`. With it, the deploy prints `BLOCKS_DEPLOYED` only once the new build is served, and exits non-zero if that is not confirmed within `--wait-live-timeout=<seconds>`, default 180.

## 0.4.0

### Minor Changes

- 5501cb6: **Breaking: the `monitoring.snsTopicArn` prop and the `hosting.monitoringTopic` attribute are removed.**

  To upgrade:

  1. Replace `monitoring: { snsTopicArn }` with `monitoring: { subscriptions: [new subs.EmailSubscription('oncall@example.com')] }` or a `UrlSubscription`.
  2. Read `hosting.monitoring`, which is `{ alarms, alarmTopics }`, instead of `hosting.monitoringTopic`.
  3. To route alarms to an existing SNS topic, call `hosting.monitoring.alarms.forEach(a => a.addAlarmAction(new cw_actions.SnsAction(myTopic)))`.

  Off-region deployments place the CloudFront 5xx alarm in a synthesized `<stackName>-CfMonitoring-<addr>` us-east-1 stack. See #481.

- 5515483: **Breaking: a config that sets `cdn.ssrDefaultTtl > 0` fails synth with `SsrCacheKeyCredentialsRequiredError` until the SSR cache key includes a credential.** Add `cacheKeyCookies: ['<your session cookie>']` or `cacheKeyHeaders: ['authorization']`, or remove `ssrDefaultTtl` and make personalized routes emit `Cache-Control: private`.

### Patch Changes

- 773cef2: The Astro adapter accepts an empty or absent `dist/client` for a pure-SSR build instead of throwing `AstroBuildOutputMissingError`. It requires only `dist/server/entry.mjs`.
- 6b7fe4c: A stack delete completes instead of hanging on the `IsrTagTableSeed` custom resource and failing with `DELETE_FAILED`.
- dae7a86: Synth emits a deprecation warning when a compute resource pins `nodejs18.x` or `nodejs20.x`. Use `nodejs22.x` or `nodejs24.x`, or omit the runtime to use the default.
- 7b7a59f: The EventBridge Scheduler role's trust policy is limited to schedules in the stack's account and region. Hosting removes a redundant CloudFront `kms:Decrypt` statement from the SSE-KMS key policy.

## 0.3.1

### Patch Changes

- 2806ae2: Ensure the hosting route cutover waits for the resolved client configuration deployment.
- 5eee114: Every published package carries an npm `keywords` array with the shared `aws-blocks` tag, so `npm search keywords:aws-blocks` finds it.

## 0.3.0

### Minor Changes

- f2f186c: The `DeleteOldBuilds` lifecycle rule expires only superseded builds after `buildRetentionDays`, never the build that is currently served. `buildRetentionDays` is now configurable from `@aws-blocks/core`.

### Patch Changes

- 1da58fd: `HostingConstruct` retains the CDKBucketDeployment custom resources, so a failed delete-time handler no longer leaves the stack in `DELETE_FAILED` on teardown.
- 4b74c7f: Adds `encodeManagedValue`, `decodeManagedValue`, `managedValueReplacer`, and `managedValueReviver` to `@aws-blocks/hosting`, so `secret()` and `config()` markers survive a JSON round-trip. `PipelineProps` takes an optional `postStage` hook that returns each stage's post-deploy steps.

## 0.2.0

### Minor Changes

- 9d4ccea: Adds `secret('KEY')` and `config('KEY')` to hosting and pipeline, which keep values in AWS Secrets Manager and SSM Parameter Store for `getSecret('KEY')` and `getConfig('KEY')` to read at runtime. Set values with `npm run secret` and `npm run config`, and run `npm run typegen` for typed keys.

## 0.1.10

### Patch Changes

- dd2350b: The `KvKeys` custom resource IAM policy grants only `cloudfront-keyvaluestore:DescribeKeyValueStore` and `UpdateKeys`. With this policy, the hosting stack deploys under Service Control Policies or permission boundaries that deny `cloudfront-keyvaluestore:ListKeys`.

## 0.1.9

### Patch Changes

- 940956e: The monitoring construct's alarm SNS topic is encrypted with a dedicated KMS key, `MonitoringAlarmTopicKey`, available as `encryptionKey` on `MonitoringConstruct`. The key adds roughly $1/month per stack, and `monitoring: { enabled: false }` or your own `snsTopic` avoids it.
- 4981137: The CDN invalidation custom resource sets `installLatestAwsSdk: false`, which removes roughly 15-30s of cold start from every hosting deploy. The only template change is the `InstallLatestAwsSdk: false` property on the `Custom::AWS` resource.
- 5c58c53: SSR framework Lambdas and Lambda@Edge compute run on `nodejs24.x`. `resolveRuntime()` defaults to `nodejs24.x` and throws `UnsupportedRuntimeError` for an unrecognized runtime instead of falling back to Node 20.

## 0.1.8

### Patch Changes

- 0284e5b: After a deploy, HTML is served from the current build, so a returning visitor with a `__dpl` cookie from a previous build no longer gets a blank page. Assets keep honoring the cookie.

## 0.1.7

### Patch Changes

- b09e568: Adds a SvelteKit framework adapter. SvelteKit apps are detected through `@sveltejs/kit` and deployed with `@sveltejs/adapter-node` on Lambda, fronted by CloudFront and S3, with no manual setup.

## 0.1.6

### Patch Changes

- 9586841: The docs cover custom domain configuration with Route 53 and bring-your-own DNS.

## 0.1.5

### Patch Changes

- 71eb746: Hosting fixes eleven issues, among them Astro SSR `/_image` content types, the image optimizer on Next 15.x, wildcard redirects, and Nuxt IPX remote images. A missing static asset returns `404 NoSuchKey`, and the new `quotas.maxRouteChunks` hosting prop raises the 64-chunk route cap.
- 71eb746: `VERIFIED_OPENNEXT_RANGE` covers `>=3.10.0 <3.11.0 || >=4.0.0 <4.1.0`, so apps on OpenNext 4.0.x no longer trip the out-of-range warning.

## 0.1.4

### Patch Changes

- 9075b81: Adds `basePath` and `quotas` options to `Hosting`, and the Nitro adapter detects Nuxt's `app.baseURL`. SSR header rules no longer take CloudFront behavior slots, and pages over the behavior budget are demoted to SSR or grouped instead of failing the build.

## 0.1.3

### Patch Changes

- 162c47d: The image-optimization Lambda no longer reserves concurrency by default. The hardcoded `reservedConcurrency: 10` made `cdk deploy` fail on fresh AWS accounts, and you can set `compute.imageOptimization.reservedConcurrency` to cap it.

## 0.1.2

### Patch Changes

- 42adb51: `framework: 'static'` always produces multi-page routing, and a multi-page site without its own `404.html` gets a built-in default 404 page. If you relied on SPA-fallback routing with `framework: 'static'`, switch to `framework: 'spa'`.
- 061a0b2: A redeploy uploads assets before the CloudFront build-id cutover, so new visitors no longer get a 403 during a deployment.

## 0.1.1

### Patch Changes

- 270c049: Ports documentation from the internal staging repo.
- c0558f3: Minor improvements

## 0.1.0

Initial version
