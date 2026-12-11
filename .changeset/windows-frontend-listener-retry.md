---
'@aws-cdk-blocks/core': patch
'aws-cdk-blocks': patch
---

On Windows, the dev server records the processes of its frontend more reliably on a busy machine. `npm run dev:stop` and the next `npm run dev` use that record to stop a frontend that outlived its dev server, for example after the dev server was killed. The dev server looked for those processes once: when `netstat` or the process query was slow, it recorded none, and the frontend kept its port. It now looks again for about a minute, and prints a warning if it still finds none.
