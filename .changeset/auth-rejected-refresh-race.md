---
"@aws-cdk-blocks/bb-auth": patch
"aws-cdk-blocks": patch
---

A session is no longer signed out when two requests refresh it at the same time, one refresh is rejected, and the rejection is written before the successful refresh. This happens with an identity provider that rotates refresh tokens without a grace period: of two parallel requests sent after the access token expired, the second refresh is rejected because the first one rotated the token. The successful refresh now keeps the session if it finishes within 60 seconds of the rejection. Sign-out and `auth.admin.revokeUserSessions` still end the session whatever order the refreshes finish in.
