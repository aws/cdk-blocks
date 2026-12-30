---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A Nuxt / Nitro route rule `'/': { prerender: true }` now serves only the home page and the build's static files from S3. Behind CloudFront and the ALB it sent every path there, so server-rendered pages and API routes returned 404. Behind CloudFront, files at the top of `public/` are now served from S3 with or without that rule, including HTML files (`google123.html`) and names that a browser percent-encodes (`my file.txt`).

With that rule, a file at the top of `public/` is now found only under the URL a browser sends for its name: link to `/Q&A.pdf`, not `/Q%26A.pdf`. A file with `+` in its name is no longer reachable behind CloudFront; rename it.
