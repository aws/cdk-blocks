---
'@aws-cdk-blocks/hosting': patch
'aws-cdk-blocks': patch
---

Next.js: a second `revalidateTag()` in quick succession, or one during a render, no longer leaves the old page up. A page that read its data before the second call and was stored after it counted as fresh for its whole `revalidate` time. Hosting now compares the call with the time the page's render started, and invalidates the page in CloudFront once more when a call came in while a visitor's request was rendering it. This applies where Hosting sets up on-demand revalidation: `@opennextjs/aws` 4.1.14 or later, with the `open-next.config.ts` that the adapter generates and no `runtime: 'edge'` routes.

`revalidatePath()` still doesn't refresh data that a page reads with `'use cache'` on every request. Shortly after the first visit such data sometimes ran again by chance, and it no longer does. Give it a `cacheTag()` and call `revalidateTag()`.
