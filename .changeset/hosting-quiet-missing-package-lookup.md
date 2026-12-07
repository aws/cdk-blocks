---
'@aws-cdk-blocks/hosting': patch
---
Stop the Next.js adapter from printing an `ENOTDIR` stack trace when the optional `@opennextjs/aws` package is not installed. The lookup now returns quietly and the existing fallback message is unchanged. An app-local install still takes precedence over a workspace-root install.
