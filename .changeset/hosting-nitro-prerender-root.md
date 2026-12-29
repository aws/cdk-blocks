---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A Nuxt / Nitro route rule `'/': { prerender: true }` now serves only the home page and its payload from S3. It sent every path there, so server-rendered pages and API routes failed.
