# Running cdk-nag and other compliance checks on an AWS CDK Blocks app

An AWS CDK Blocks app is a normal CDK app. `cdk-blocks/index.cdk.ts` creates the `cdk.App`, awaits `BlocksStack.create(app, ...)`, then adds `Hosting`. So the security and compliance tooling you use on other CDK apps works here too. This guide covers:

- where to register [cdk-nag](https://github.com/cdklabs/cdk-nag) (or another check) and how to run it;
- which CDK Blocks resources it covers, given that CDK Blocks adds some resources during synthesis;
- scanning the synthesized templates in `cdk.out` as a second check;
- recording suppressions for findings that are intentional.

## 1. Register the check in `cdk-blocks/index.cdk.ts`

Install cdk-nag as a dev dependency at the app root:

```bash
npm install --save-dev cdk-nag
```

Register the rule pack on the app at the end of `cdk-blocks/index.cdk.ts`, after `BlocksStack.create` and `Hosting`:

```ts
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
// ...the scaffolded imports

const app = new cdk.App();
// ...
export const blocksStack = await BlocksStack.create(app, stackName, { /* ... */ });

if (!sandboxMode || previewMode) {
  new Hosting(blocksStack, 'Hosting', { /* ... */ });
}

// Check the whole app: every stack, every resource CDK Blocks creates.
cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
```

This is the cdk-nag 3.x API. cdk-nag 3 is a CDK policy-validation plugin: it runs once synthesis is over and walks the finished construct tree. The scaffold's `aws-cdk-lib` range (`^2.275.0`) supports it. Other packs (`NIST80053R5Checks`, `HIPAASecurityChecks`, `ServerlessChecks`, ...) register the same way.

cdk-nag 2.x registers as a CDK Aspect instead:

```ts
import { Aspects } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag'; // cdk-nag@2

Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
```

Any other check of your own that implements `IAspect` goes in the same place, with `Aspects.of(app).add(...)`.

## 2. Run it

The check runs whenever the app synthesizes:

- `npm run deploy` (production) and `npm run sandbox:deploy` (sandbox) print the findings during synthesis. A cdk-nag error finding fails the synth, so the deploy stops before anything changes in your account.
- `npx cdk synth` from the app root is a dry run of the production synth: it checks the app without deploying. The `app` command in `cdk.json` already runs the entry with the `cdk` export condition (`tsx -C cdk`), so you don't pass `--conditions=cdk` yourself. Add `--context sandboxMode=true` to check the sandbox shape instead.

cdk-nag 3 also writes its findings to `validation-report.json` in the cloud assembly directory. cdk-nag 2 writes one CSV report per stack and pack there (`AwsSolutions-*-NagReport.csv`).

## 3. What the check covers

CDK Blocks registers its own Aspects on the backend: one that adds the API front door (the `cloudfront` tier's CloudFront `Distribution`, or the API's WAF), plus others that pack IAM role policies, apply the permissions boundary, name CloudFront and Lambda layer resources after the app, and make functions wait for `Database` migrations. Some of these add or change resources during synthesis, after your `index.cdk.ts` has finished running.

Your check still sees them:

- **cdk-nag 3**, and any other `Validations` plugin, runs after every Aspect, so it checks the final tree.
- **An Aspect you add to the app** (cdk-nag 2, or your own) also visits the resources CDK Blocks adds during synthesis. With `apiFrontDoor: 'cloudfront'`, for example, it visits the `ApiFrontDoor` Distribution. A unit test in `packages/core` (`user aspect on the app visits the cloudfront front-door Distribution`) checks this.

An Aspect that *changes* resources can still run before or after a CDK Blocks Aspect that changes the same ones. If what you need to verify is the deployed template exactly as it is, scan the templates (next section).

## 4. Scan the synthesized templates as well

A template scan checks the final CloudFormation output whatever the Aspect order, and works for rules written outside CDK. Synthesize, then point the scanner at the templates:

- production: `cdk.out/*.template.json` (written by `npx cdk synth`, and copied there by `npm run deploy`);
- sandbox: `.cdk-blocks-sandbox/cdk.out/*.template.json`.

For example, with [CloudFormation Guard](https://github.com/aws-cloudformation/cloudformation-guard) in CI:

```bash
npx cdk synth --quiet
for template in cdk.out/*.template.json; do
  cfn-guard validate --rules guard-rules/ --data "$template" || exit 1
done
```

`guard-rules/` is your directory of Guard rules, for example from the [AWS Guard Rules Registry](https://github.com/aws-cloudformation/aws-guard-rules-registry).

## 5. Record suppressions

Some findings describe CDK Blocks defaults you've decided to keep. Two examples: API Gateway methods without an authorizer (`AwsSolutions-APIG4`), because every API method checks the caller itself with `auth.requireAuth(context)`, and the AWS managed `AWSLambdaBasicExecutionRole` policy (`AwsSolutions-IAM4`). Acknowledge each one with a written reason, so the decision is on record next to the code:

```ts
// cdk-nag 3
cdk.Validations.of(blocksStack).acknowledge({
  id: 'AwsSolutions-APIG4',
  reason: 'Each API method authorizes the caller with auth.requireAuth(context).',
});
```

```ts
// cdk-nag 2
import { NagSuppressions } from 'cdk-nag';

NagSuppressions.addStackSuppressions(blocksStack, [
  { id: 'AwsSolutions-APIG4', reason: 'Each API method authorizes the caller with auth.requireAuth(context).' },
]);
```

Keep suppressions as narrow as you can. Acknowledge a single finding of a granular rule (cdk-nag 3: `AwsSolutions-IAM5[Action::s3:GetObject*]`; cdk-nag 2: `appliesTo`), and acknowledge on the construct that owns the resource when it exists by the time you call it. A resource CDK Blocks adds during synthesis, such as `ApiFrontDoor`, doesn't exist yet when `index.cdk.ts` runs. Acknowledge its findings on `blocksStack` instead. In cdk-nag 2, `NagSuppressions.addResourceSuppressionsByPath` throws `did not match any resource` for such a path.

cdk-nag findings and CDK Blocks' own synth annotations (ids such as `blocks:apigateway:access-logging-disabled`) are separate. Acknowledging one doesn't hide the other. A CDK Blocks **warning** is about your app's configuration: fix the configuration rather than acknowledging the warning to quiet the output. A CDK Blocks **info** reports the tradeoff of a default, and you acknowledge it by its id with `Annotations.of(blocksStack).acknowledgeInfo(...)` once you've read it. See D-033 in [DECISIONS.md](../DECISIONS.md).
