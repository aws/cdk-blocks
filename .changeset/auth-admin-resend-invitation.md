---
'@aws-cdk-blocks/bb-auth': patch
---

`auth.admin.createUser` takes a `messageAction` option, `'RESEND'` or `'SUPPRESS'`, as Cognito's `AdminCreateUser` does. `createUser(username, { messageAction: 'RESEND' })` sends the invitation again to a user who has not signed in yet and resets the expiry of their temporary password, without creating a user. A user that does not exist is refused with `UserNotFoundException`, and one that has already signed in with `UnsupportedUserStateException`. `suppressInvite: true` keeps working and means `messageAction: 'SUPPRESS'`; combining it with `'RESEND'` is refused with `InvalidParameterException`.
