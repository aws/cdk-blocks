---
"@aws-cdk-blocks/bb-auth": patch
---

`Auth` with `featurePlan: 'lite'` now fails at synth while refresh token rotation is on, which is the default. Cognito does not offer rotation on the Lite plan, so this configuration used to synthesize and then fail at deploy. Set `session: { refreshTokenRotation: false }` to use Lite. Without rotation, a stolen refresh token works until it expires or is revoked. To move a deployed app to Lite, turn rotation off in one deploy and set `featurePlan: 'lite'` in the next.
