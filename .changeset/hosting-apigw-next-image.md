---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Next.js image optimization now works behind the API Gateway front doors. The HTTP and REST doors route `/_next/image` (under the app's `basePath`, when it has one) to the image function, and the REST door hands that function the event format it reads. Before, neither door had a route for it, so every `next/image` request got a 404.
