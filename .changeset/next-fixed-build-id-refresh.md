---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

A Next.js app with a fixed `generateBuildId` no longer shows a timed page (`revalidate`, `'use cache'`) from build time for about 5 minutes after an update. While a deploy was replacing the server, the previous server could queue a refresh that the new revalidation function was unable to complete, and SQS then dropped the new server's refreshes of that page as duplicates. Each build's refreshes now count separately, and the revalidation function is updated before the server takes traffic. Queues are updated in place and keep their messages.
