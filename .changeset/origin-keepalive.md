---
'@aws-cdk-blocks/hosting': patch
'@aws-cdk-blocks/core': patch
'@aws-cdk-blocks/bb-container-compute': patch
'aws-cdk-blocks': patch
---

CloudFront keeps its connections to a regional API Gateway API open for 60 seconds between requests, and to an Application Load Balancer for 50 seconds, instead of 5. On a site with little traffic, fewer requests wait for a new connection to the stack's Region. This covers server-rendered pages (Next.js, Nuxt, SvelteKit, Astro on `compute.type: 'lambda'`), Nuxt images, the API of a backend with `apiFrontDoor: 'cloudfront'`, and the stacked CloudFront and ALB front door. API calls of a backend on the default `apiFrontDoor`, and API calls through a custom front door (`frontDoor: { kind: 'custom' }`), are unchanged. The next deploy updates the distribution in place.
