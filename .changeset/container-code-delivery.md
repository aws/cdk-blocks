---
"@aws-cdk-blocks/core": patch
"@aws-cdk-blocks/bb-container-compute": patch
"aws-cdk-blocks": patch
---

The container compute's code bundling, upload, boot script and default image now live in core so every container-based compute shares them, and the boot script sends the token named by `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` to the credentials endpoint, as EKS Pod Identity requires.
