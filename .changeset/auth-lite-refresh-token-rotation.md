---
"@aws-cdk-blocks/bb-auth": patch
---

`Auth` with `featurePlan: 'lite'` now fails at synth while refresh token rotation is on, which is the default, for a user pool the block creates. Cognito does not offer rotation on the Lite plan, so this configuration used to synthesize and then fail at deploy. Set `session: { refreshTokenRotation: false }` to use Lite. Without rotation, a stolen refresh token works until it expires or is revoked. If your app removes `RefreshTokenRotation` from the app clients with a CDK override, synth now fails too: set the option instead of the override. To move a deployed app to Lite, turn rotation off in one deploy and set `featurePlan: 'lite'` in the next; this order follows from Cognito's API and was not tested through CloudFormation. A pool wrapped with `userPool` is not checked.
