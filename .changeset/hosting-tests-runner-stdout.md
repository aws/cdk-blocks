---
"@aws-cdk-blocks/hosting": patch
---

Stabilize the Astro, Next.js, Nuxt and SvelteKit adapter tests: the adapters' progress lines and the SvelteKit build no longer print to the test process's stdout, which `node --test` also reads the test results from. On Node 22 a line such as `🔗 Detected …` that arrived together with one of the runner's messages could fail the whole file with "Unable to deserialize cloned data due to invalid or unsupported version." Runtime behavior is unchanged.
