---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Server-rendered apps on the CloudFront door with Lambda compute receive the visitor's `Referer`, or none when the visitor sent none, as they already do on the other doors.

Until now, `Referer` in these apps held the origin-verify secret, as the README describes. If your app logged that header, returned it or redirected to it, deploy this release and then rotate the secret: raise `serverOrigin.verifySecretRotation` in `frontDoor.features` by one (`1` if you never set it) and deploy again. The server origin can answer 403 for a short time during that deploy, so choose a quiet window.
