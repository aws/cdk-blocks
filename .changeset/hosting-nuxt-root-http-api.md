---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Fix a Nuxt / Nitro 2 app whose prerendered home page answered 404 or 500 behind an API Gateway HTTP API. The home page now comes from S3 there, like the other prerendered pages. In a `node-server` build, a prerendered page or public file that still reaches the server function (such as `/robots.txt/`) no longer gets a broken response: the server renders the page, or answers an ordinary 404 for a file.

Behind an HTTP API, a static home page in an app with a server now answers only `GET` and `HEAD` from S3; other methods reach the server. A static route or a redirect source that ends in a slash no longer stops synth there: the server answers those paths, and synth warns, except for the home page under a base path.
