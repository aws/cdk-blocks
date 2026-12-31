---
"@aws-cdk-blocks/hosting": minor
"aws-cdk-blocks": patch
---

Next.js 16.5 and OpenNext 4.3.1 work with the Next.js adapter. The verified range is now `@opennextjs/aws` `>=3.10.0 <3.11.0 || >=4.0.0 <4.4.0`.

- An app that doesn't declare `@opennextjs/aws` builds with 4.3.1 on Next.js 16.5.2 or later and 15.5.31 or later, and with 4.3.0 on older versions (it was 4.1.14). An app that declares a version keeps it.
- New synth warning `@aws-cdk-blocks/hosting:OpenNextSecurityAdvisory` when the OpenNext version that builds the app is in the affected range of a security advisory OpenNext has published. It names the versions to move to: OpenNext 4.3.1 or later with Next.js 16.5.2 or later, or 15.5.31 or later on 15.x.
- A route with `runtime = 'edge'` answers on Next.js 16.5, and one that uses `after()` answers on every version in the verified range when its function uses OpenNext's `aws-lambda` wrapper, as the generated config does. Before, OpenNext waited for work that only finishes once the response has been read.
- An image the optimizer rejects (such as an SVG) or can't find always returns its 4xx status. For some builds it was a 500.
