---
'@aws-cdk-blocks/bb-auth': minor
'aws-cdk-blocks': patch
---

`Auth` (`store: 'builtin'`): a directly federated provider can now hand its own tokens to `onSignIn`. Set `exposeProviderTokens: true` on a `type: 'oidc'` entry (or spread it onto a `github()`, `customOauth2()` or `stubIdp()` entry), and `onSignIn` receives that sign-in's `refreshToken` and `accessToken`, with their expiry times when the provider states them, as `providerTokens` in a new third argument. An app that offers Sign in with Apple can keep the refresh token, encrypted, and revoke it at Apple when the user deletes their account, as App Store Review Guideline 5.1.1(v) requires; the README shows how. The option is off by default, and an `onSignIn` that takes only `(user, context)` works unchanged. The tokens are never sent to the client, logged or written to an audit record, and `providerTokens` is not enumerable, so serializing or logging the argument leaves them out. A default-store block refuses the option: Cognito does not pass the provider's tokens on.
