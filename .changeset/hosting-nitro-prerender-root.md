---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A Nuxt / Nitro route rule `'/': { prerender: true }` now serves only the home page and the build's static files from S3. Behind CloudFront and the ALB it sent every path there, so server-rendered pages and API routes returned 404. HTML files at the top of `public/` (`google123.html`) are now served from S3 with or without that rule.
