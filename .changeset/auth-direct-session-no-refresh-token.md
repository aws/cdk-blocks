---
"@aws-cdk-blocks/bb-auth": minor
"aws-cdk-blocks": patch
---

A `type: 'oidc'` provider of a `store: 'builtin'` block takes a new option, `keepSessionWithoutRefreshToken`. Some providers issue no refresh token to a web client, Google among them unless the sign-in asks for `access_type=offline`. Such a session ends when the provider's access or ID token expires, about an hour after sign-in, although its cookie lasts `session.ttlSeconds`. With `keepSessionWithoutRefreshToken: true`, a sign-in from that provider that got no refresh token lasts `session.ttlSeconds` from sign-in instead, like its cookie and its row in the session store. The block never tries a refresh for it, so neither use nor `getAuthSession({ forceRefresh: true })` extends it or ends it early.

The trade-off: nothing checks the user with the provider again before the session ends, so a user disabled or removed at the provider stays signed in for up to `session.ttlSeconds`. The provider's tokens keep their own expiry. Turning the option off, removing the provider from `providers`, or changing its `issuer` ends the sessions it kept once their provider token has expired. The option is off by default; without it, such a session still ends when its provider token expires. It is not accepted on `github()`, `customOauth2()` or `stubIdp()` entries, or on a default-store block's `type: 'oidc'` entry.
