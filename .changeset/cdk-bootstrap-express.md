---
"@aws-cdk-blocks/core": patch
"aws-cdk-blocks": patch
"@aws-cdk-blocks/create-blocks-app": patch
"@aws-cdk-blocks/hosting": patch
---

The `cdk bootstrap` command that `npm run sandbox` prints for an account and Region that were never bootstrapped now passes `--express`: `npx cdk bootstrap aws://<account-id>/<region> --app= --express`. CloudFormation then creates the `CDKToolkit` stack in Express mode, reporting each resource complete without waiting for it to stabilize, so the bootstrap finishes sooner. CDK CLI versions before 2.1129.0 ignore the flag and bootstrap as before.

Express mode runs with CloudFormation rollback off, and `cdk bootstrap` has no option to turn it on, so a bootstrap that fails while it creates the stack leaves the failed stack in place, possibly with the version parameter that the bootstrap check reads. The sandbox message therefore says to delete that failed stack before you bootstrap again, and names the stack that `cdk bootstrap` creates (`CDKToolkit`, or the `toolkitStackName` of `cdk.json`), the account and the Region. `npm run deploy` keeps printing the command without `--express`, as production deploys never use Express mode.

The `@aws-cdk-blocks/hosting` README now shows the `us-east-1` bootstrap command for Lambda@Edge with `--app=`, as the bootstrap check prints it.
