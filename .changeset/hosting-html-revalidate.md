---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Prerendered HTML behind the CloudFront door now answers a repeat request's `If-None-Match` with `304 Not Modified`. HTML files are uploaded with `Cache-Control: max-age=0, must-revalidate` instead of `no-cache, no-store, must-revalidate`, so browsers keep a copy and revalidate it on every view; behind the CloudFront door most HTML also carries `s-maxage`, described in its own entry. A deploy's new HTML is served as soon as its route table has reached the edge, because every HTML request resolves to the current build's key. Files listed in `staticAssets.noCachePaths` keep `no-cache, no-store, must-revalidate`. A `304` for an HTML page still moves the skew-protection cookie to the current build. On the ALB and API Gateway doors, HTML gets the same `Cache-Control`, and the asset proxy's `304 Not Modified` now carries the app's header rules, as its `200` does, so a reload keeps a configured header such as `Referrer-Policy`.
