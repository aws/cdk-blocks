---
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

Behind the ALB and API Gateway doors, a request for a static file too large for the door now gets a `500` that says so, and the asset proxy logs the request path. It was a bare `502` from the gateway. Byte ranges of such a file still work. The synth warning `@aws-cdk-blocks/hosting:AssetExceedsProxyLimit` now also lists the files that fit only gzipped, which a client that doesn't accept gzip can't get whole, and no longer lists files of about 750 to 780 KB behind the ALB, which load.
