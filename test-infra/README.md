# test-infra

Infrastructure for CI that is deployed once and not torn down between test runs:

- [Persistent test VPCs](#persistent-test-vpcs) (`vpc-test-stack.ts`) for the VPC and Compute smoke suites.
- [GitHub OIDC role for E2E](#github-oidc-role-for-e2e-github-oidc-stackts) (`github-oidc-stack.ts`): the roles, the agent bench resources and the pool of E2E accounts.

## Persistent test VPCs

The VPCs are persistent because a VPC takes 2–3 minutes to create, its deletion can fail while Lambda ENIs linger for 10–20 minutes, and concurrent CI runs that each create a VPC hit the VPCs-per-Region quota. That quota is 5 by default; the E2E pool accounts request 20 (step 5 of [More E2E accounts](#more-e2e-accounts)).

### Stacks

The app is `vpc-test-app.ts`; `vpc-test-stack.ts` builds the stacks and
`vpc-test-stack.test.ts` checks them (`npm test`).

There are two persistent VPCs, one per smoke suite, so the two suites never
contend for a single VPC's per-service private-DNS interface endpoints (AWS
permits only one such endpoint per service per VPC).

| Stack | Consumed by | CI lane |
|-------|-------------|---------|
| `BlocksTestVpc` | `test-apps/vpc-smoke/`, and `test-apps/compute-smoke/` in `e2e-compute-endpoints.yml` | E2E VPC Smoke (the suite's tests are switched off) and E2E Compute Endpoints, both in `blocks-test-vpc-<n>` |
| `BlocksComputeTestVpc` | `test-apps/compute-smoke/` | E2E Compute Smoke (no lock) |
| `BlocksComputeTestVpcEndpoints` | permanent endpoints in `BlocksComputeTestVpc` | E2E Compute Smoke |

- `BlocksTestVpc` has **no** endpoints. The apps that use it deploy with
  `provisionEndpoints: true`, so `finalizeVpc` creates the endpoints in the
  app's own stack, exercising the real auto-detection path end-to-end. Only one
  such app may run per account at a time, hence the shared group.
- `BlocksComputeTestVpc` has **permanent** S3 and DynamoDB gateway endpoints and
  SQS and CloudWatch Logs interface endpoints (private DNS on), in the
  `BlocksComputeTestVpcEndpoints` stack. compute-smoke deploys with
  `provisionEndpoints: false`, so any number of Compute Smoke runs and legs
  share the VPC at once.

The permanent endpoints are configured like the framework's: gateway endpoints
on every subnet's route table, interface endpoints in the private subnets. One
difference: the framework's endpoint security group admits 443 only from the
app's compute security group; the permanent one admits 443 from the VPC CIDR,
since it can't name a group each test stack creates and deletes. The
framework's own endpoints and that narrower rule are checked by compute-smoke's
template test (Unit Tests, every PR) and deployed for real by
`.github/workflows/e2e-compute-endpoints.yml` (nightly, and on PRs that change
VPC or compute code). If compute-smoke gains a Building Block that needs another
endpoint, its template test fails until `COMPUTE_TEST_VPC_ENDPOINTS` in
`vpc-test-stack.ts` lists it.

The endpoints are in their own stack because CI deploys `BlocksComputeTestVpc`
from each run's checkout. `BlocksComputeTestVpc` exports the subnet and route
table IDs the endpoints stack imports, so a checkout from before the endpoints
can't delete them: CloudFormation refuses to remove an export in use, and that
run fails at "Ensure persistent compute test VPC". A merge queue run contains
main, so this only affects runs that started before the endpoints were merged.

### Deploy

The E2E VPC Smoke, E2E Compute Smoke and E2E Compute Endpoints jobs deploy their stacks on every run (a no-op when nothing changed). Deploy by hand in a new account, in `us-east-1`:

```bash
cd test-infra
npm install
npx cdk deploy BlocksTestVpc
npx cdk deploy BlocksComputeTestVpc BlocksComputeTestVpcEndpoints
# or all three at once:
npx cdk deploy --all
```

Deploy `BlocksComputeTestVpcEndpoints` only when no stack in the account has its
own endpoints in `BlocksComputeTestVpc` (a compute-smoke stack from before the
permanent endpoints); otherwise its endpoints fail to create with "already has
a route with destination-prefix-list-id" or "private-dns-enabled cannot be set".

Each stack outputs its VPC ID. Set the `VPC_TEST_VPC_ID` environment variable
for the downstream test stack you're running:

```bash
stack_name=BlocksTestVpc # Use BlocksComputeTestVpc for the compute smoke app.
export VPC_TEST_VPC_ID=$(aws cloudformation describe-stacks \
  --stack-name "$stack_name" \
  --query 'Stacks[0].Outputs[?OutputKey==`VpcId`].OutputValue' \
  --output text)
```

### Reference from test apps

Each test app reads the VPC ID from the `VPC_TEST_VPC_ID` env var or `-c vpcId=vpc-xxx` CDK context:

```bash
cd test-apps/vpc-smoke
VPC_TEST_VPC_ID=vpc-abc123 NODE_OPTIONS="--conditions=cdk" npx cdk deploy
```

### Resources created

Each VPC stack is intentionally bare — a VPC and one NAT gateway, nothing else,
and no Aurora cluster. Only `BlocksComputeTestVpcEndpoints` adds endpoints (see
[Stacks](#stacks)).

| Resource (per stack) | Purpose | Cost |
|----------------------|---------|------|
| VPC (2 AZs) | Network isolation for the smoke-test app's Lambda | — |
| 1 NAT gateway | Egress for private-with-egress subnets | ~$32/mo |
| Public / private-with-egress / isolated subnets | Cover every placement the app may select | — |
| `VpcId` CfnOutput | Consumed by the app stack via `VPC_TEST_VPC_ID` | — |

`BlocksComputeTestVpcEndpoints` adds 2 interface endpoints in 2 AZs, about
$29.20 a month per account plus $0.01/GB processed: about $263 a month over the
9 E2E accounts. The gateway endpoints are free.

The two stacks use 2 VPCs of the Region's quota: 5 by default, 20 in an E2E
pool account once its increase is granted. Account for that before adding more
persistent VPCs here.

### Do NOT Delete

All three stacks are tagged with `blocks:do-not-delete=true`. Deleting one will
break the corresponding smoke tests in CI until redeployed.

### Changing the endpoints

Compute Smoke runs share `BlocksComputeTestVpc` and its endpoints without a
lock, and each run deploys both stacks from its own checkout. The merge queue run
of a PR that changes them therefore changes them for every run in its E2E
account, and runs without the PR put them back until it is merged. Keep such
changes additive (add an endpoint first; remove an old one in a later PR). When
two runs deploy a change at once, one waits and tries again.
Both stacks leave CDK's version metadata out of their templates, so a branch on
another aws-cdk-lib version deploys the same templates (a no-op) unless that
version changes what the VPC or endpoint constructs synthesize. A PR that
changes only `test-infra/` selects no E2E job, so put an `E2E: compute-smoke`
trailer on its head commit to deploy the change once, in its own account,
before it merges; after the merge, runs from main deploy it to the other
accounts. The export lock that stops old checkouts also stops the endpoints
stack from dropping one of the VPC stack's exports in a single deploy: first
keep the export with `Stack.exportValue` in `BlocksComputeTestVpc`, deploy,
then remove it.

### Leaked app stacks

A compute-smoke stack left behind by a run that could not tear down keeps its
endpoints: one from E2E Compute Endpoints in `BlocksTestVpc`
(`bb-test-compute-<id>-gw-ep-<n>-<attempt>`), or one from before the permanent
endpoints in `BlocksComputeTestVpc`. In `BlocksTestVpc` every later run that
creates endpoints fails; in `BlocksComputeTestVpc` the endpoints stack fails to
deploy. The errors read "already has a route with destination-prefix-list-id"
or "private-dns-enabled cannot be set". cleanup-stacks.yml sweeps these stacks
on its schedule; to unblock sooner, delete the stack and its `-vpc-ref` sibling
in that account.

### Rolling back

Merge the revert on main, then right away delete `BlocksComputeTestVpcEndpoints`
in all nine E2E accounts. Not the other way round: until the revert is on main,
the next run's "Ensure persistent compute test VPC" recreates the stack.
Between the two steps every main-based Compute Smoke run fails at that Ensure
step with "Cannot delete export BlocksComputeTestVpc:... as it is in use by
BlocksComputeTestVpcEndpoints" (CloudFormation rolls back, nothing leaks). To
avoid that red window, disable the Compute Smoke job in the same revert and
enable it again once the stack is gone everywhere. The next main-based run's
Ensure step then drops the exports (or deploy `BlocksComputeTestVpc` from main
by hand).

## GitHub OIDC role for E2E (`github-oidc-stack.ts`)

PR E2E jobs, including Dependabot PRs, run third-party code with AWS
credentials. They therefore run in dedicated E2E accounts that hold only
test stacks. Deploy this stack only into such accounts. CDK deploys from E2E
jobs run with the CDK bootstrap execution role.

This stack creates, in each of them:

| Resource | Purpose |
|----------|---------|
| GitHub OIDC identity provider | Lets GitHub Actions exchange its OIDC token for AWS credentials (skipped if `GITHUB_OIDC_PROVIDER_ARN` is set) |
| `blocks-github-e2e` role | Assumable only by jobs in this repo's `e2e` GitHub environment. Permissions: see the list below |
| `blocks-github-bench` role | Account 1 only (`E2E_AGENT_BENCH=1`). Agent bench (`agent-bench.yml`), assumable only by jobs in this repo's `agent-bench` GitHub environment; Bedrock model invocation and `bench/*` in the bench bucket |
| Agent bench bucket | Account 1 only (`E2E_AGENT_BENCH=1`). Per-cell bench results and the baseline the PR scoreboard compares against |

The `blocks-github-e2e` role permits:

- CDK deploys.
- CloudFormation reads and Amplify backend deployments through the `AWSCloudFormationReadOnlyAccess` and `service-role/AmplifyBackendDeployFullAccess` managed policies.
- E2E stack and bucket cleanup.
- The `cleanup-stacks.yml` quota sweeps: REST APIs, API Gateway CloudWatch roles, CloudFront response headers policies, orphaned Lambda/RDS log groups, orphaned E2E Cognito user pools.
- The `cleanup-stacks.yml` describe-only check on Amplify sandbox tables a stuck delete left behind.
- Cognito admin calls.
- Reading the Supabase test secret.

The stack is pinned to `us-east-1`, the region every E2E workflow and
`cleanup-stacks.yml` use. It is deployed by hand, once per account, not by
CI:

```bash
cd test-infra
npx cdk bootstrap aws://<e2e-account-id>/us-east-1   # once per account
E2E_ACCOUNT_ID=<e2e-account-id> npm run deploy:oidc
```

The app (`github-oidc-app.ts`) refuses to synthesize unless `E2E_ACCOUNT_ID` is
set and matches the account of the active credentials.

An IAM OIDC provider is a per-account singleton for its URL. If the account
already has one for `token.actions.githubusercontent.com`, pass its ARN so the
stack reuses it instead of failing with `EntityAlreadyExists`:

```bash
E2E_ACCOUNT_ID=<e2e-account-id> \
GITHUB_OIDC_PROVIDER_ARN=arn:aws:iam::<e2e-account-id>:oidc-provider/token.actions.githubusercontent.com \
  npm run deploy:oidc
```

Add the `RoleArn` output to the `AWS_ROLE_ARNS` secret (step 6 of
[More E2E accounts](#more-e2e-accounts)).

### Agent bench (account 1)

The agent bench isn't spread over the pool. Account 1 also holds its role and
results bucket. Deploy account 1 with `E2E_AGENT_BENCH=1`, every time: a deploy
without it removes the bench role (the bucket is retained).

```bash
E2E_ACCOUNT_ID=<account-1-id> E2E_AGENT_BENCH=1 npm run deploy:oidc
```

After the deploy, in account 1:

1. Set the `BenchRoleArn` output as the `BENCH_ROLE_ARN` secret of the
   `agent-bench` GitHub environment, and as a Dependabot secret.
2. Set the `BenchBucketName` output as the `BENCH_BUCKET` variable of that
   environment.
3. Submit the one-time Anthropic use case details form (Bedrock console model
   catalog, or `PutUseCaseForModelAccess`). The bench calls Anthropic models
   on Bedrock.
4. Activate each bench model's one-time AWS Marketplace subscription: invoke
   the model once (for example, from the Bedrock console playground) as a
   principal with `aws-marketplace:Subscribe`, `aws-marketplace:Unsubscribe`
   and `aws-marketplace:ViewSubscriptions`. The bench role has only the
   Bedrock invoke actions, so it cannot subscribe.
5. Check the Bedrock quotas for the bench model before its first run.

Each role trusts only its own GitHub environment, so jobs in `agent-bench`
can't assume `blocks-github-e2e` and jobs in `e2e` can't assume
`blocks-github-bench`.

### More E2E accounts

PR E2E jobs are spread over a pool of E2E accounts, all behind the same `e2e`
GitHub environment. `.github/actions/e2e-slot` maps each PR to one account (PR
number mod the number of accounts); runs without a PR use account 1. The E2E
Hosting legs add a fixed per-leg offset (0 to 8) to the PR number, so one
run's Hosting stacks, their REST API deletes (one every 30 seconds per
account) and their CloudFront Function creates use every account. Every pool
account runs this stack unchanged, so every account's role has the same
permissions and trusts the same `e2e` environment. The pool spreads quota; it
does not separate the accounts from each other, so give every pool account the
same account-level guardrails.

To add an account:

1. With credentials for the new account, bootstrap CDK and deploy this stack
   with the first two commands of
   [GitHub OIDC role for E2E](#github-oidc-role-for-e2e-github-oidc-stackts)
   (`npx cdk bootstrap`, then `npm run deploy:oidc`).
2. Create the `blocks/supabase-e2e` secret in `us-east-1` with the same value
   as in account 1. The role can only read `blocks/supabase-e2e-*` in that
   region.
3. Verify the `E2E_FROM_EMAIL` address as an SES identity in `us-east-1`.
   SES mails a confirmation link to that address; the identity works once it
   is clicked.
4. Activate the Bedrock models the E2E apps call, as for the bench above:
   invoke each one once as a principal that can subscribe (the account's
   Admin console role), because the test functions can only invoke.
   `test-apps/comprehensive` calls Claude Sonnet 4.6, Opus 4.8 and Haiku 4.5
   (the `BedrockModels` presets) and Titan Text Embeddings V2 (its
   KnowledgeBase). Isengard accounts don't submit the Anthropic use case
   form: Bedrock rejects it with `Internal Accounts should not submit use case
   details`.
5. Request the same quota increases as the other accounts, in `us-east-1`:
   VPCs per Region (20), Internet gateways per Region (20), Cognito rate of
   UserRead requests (240) and IAM roles per account (3000, which
   `cleanup-stacks.yml` warns against). Edge-optimized REST APIs stay at 120;
   that limit can't be raised, which is why the pool exists.
6. Append the new `RoleArn` to the `AWS_ROLE_ARNS` secret, a JSON array in pool
   order (account 1 first). Set it in the `e2e` environment and as a Dependabot
   secret (Dependabot runs only get Dependabot secrets).
7. Raise `E2E_ACCOUNTS` in `.github/actions/e2e-slot`. `cleanup-stacks.yml`
   builds one cleanup leg per account from that count, and its legs fail if
   `AWS_ROLE_ARNS` has a different length. `scripts/ci/e2e-slot.test.mjs`
   asserts the count, and that the E2E Hosting legs' `account-offset` values
   in `pr-e2e-hosting.yml` cover every account, so spread them over the new
   ones in the same change.

Changing the count moves most open PRs to a different account. Their old
stacks stay behind, and the cleanup leg of the old account removes them. Before
you take an account out of the pool, empty it: once the count no longer
includes it, no cleanup leg sweeps it.

`npm test` checks that each trust policy stays pinned to this repo
(`aws/cdk-blocks`) and its own environment (`e2e` or `agent-bench`) with
`StringEquals` and no wildcards, that the two roles never share one, and that
the bench is only added on request.

Renaming or moving the repo invalidates both trust policies: the `sub`
condition carries the owner and repository names with their immutable ids, so every job fails at "Configure AWS
credentials" until this stack is redeployed in each E2E account.
