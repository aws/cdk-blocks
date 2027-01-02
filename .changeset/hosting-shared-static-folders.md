---
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

Fix pages and API routes that answered 404 because a prerendered page or a public file shared their URL folder (Astro, SvelteKit, Nuxt; Next.js for folders in `public/`). A prerendered `/blog`, for example, sent `/blog/any-post` to S3. A file of the build still comes from S3; every other URL, and every method but `GET` and `HEAD`, now reaches the server, on the CloudFront, stacked, ALB and API Gateway doors. The CloudFront and stacked doors list up to 12,500 files for this and make one more KeyValueStore read (billed by AWS) per request to such a folder; synth warns when an app has more files. On the stacked, ALB and API Gateway doors these responses take a second function call and are buffered.

In such a folder, on the CloudFront and stacked doors:

- A public file without an extension, such as `/docs/LICENSE`, is served. It was a 404.
- A `+` in a URL now means a `+` in the file name, as on the frameworks' own servers. It was read as a space, so link to `a b.txt` with `%20`.

A custom adapter gets this for a static route whose `fallback` names the server compute (`default` or `server`). Synth warns about a `fallback` that names another compute, and ignores it.

`apple-app-site-association` is uploaded as `application/json` in an app with a server.
