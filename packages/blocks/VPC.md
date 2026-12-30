# VPC Support

## Cost Information

VPC support adds recurring AWS costs. Understand these before enabling:

| Resource | Cost | Notes |
|---|---|---|
| NAT Gateway | ~$32/month per gateway + $0.045/GB processed | Required for Lambda internet access from private subnets. 1 per AZ recommended for HA. |
| Interface VPC Endpoints | ~$7.20/month per endpoint per AZ | Auto-provisioned per BB (SQS, Secrets Manager, Bedrock, etc.). Adds up quickly with many BBs. |
| Gateway VPC Endpoints (S3, DynamoDB) | Free | No additional cost. |

**Example:** A 2-AZ app using KVStore + Database + AsyncJob + AppSetting:
- 1 NAT Gateway: ~$32/month
- 3 interface endpoints × 2 AZs × $7.20: ~$43/month
  (SQS from AsyncJob, SSM from AppSetting, and the always-on CloudWatch Logs
  that `finalizeVpc` provisions for every VPC-attached deployment)
- 2 gateway endpoints (S3, DynamoDB): $0
- **Total VPC overhead: ~$75/month**

Database adds no endpoint: the app reaches its cluster over the cluster's public
endpoint, through the NAT gateway (see [Database in a VPC](#database-in-a-vpc)).

Endpoints other than CloudWatch Logs are provisioned only from the requirements
the BBs in scope declare — an app without AppSetting or an auth BB gets no SSM
endpoint, dropping this example to ~$61/month. Only CloudWatch Logs (Lambda log
delivery) and the free S3 gateway endpoint (config/secrets/migrations at cold
start) are always added.

> **Most AWS CDK Blocks apps don't need a VPC.** All Building Blocks communicate with AWS services over HTTPS through public endpoints by default. A VPC adds cost and complexity — only use one when you have a specific requirement for it.

## When to Use a VPC

**Use a VPC when:**
- You need to connect to VPC-bound resources (ElastiCache, existing RDS clusters, internal services)
- Compliance requires network-level isolation (no public internet egress for Lambda)
- You're integrating with an organization's existing VPC topology
- You need security group rules to restrict traffic between services

**Don't use a VPC when:**
- You're building a standard web app with CDK Blocks' built-in data stores (KVStore, Database)
- Your only AWS interactions are through Building Blocks (they handle connectivity automatically)
- You want to minimize cost and operational complexity
- You're prototyping or building an MVP

## Usage

Place your app in a VPC by passing a standard CDK VPC to `BlocksStack` or `BlocksBackend`:

```typescript
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

const vpc = new ec2.Vpc(app, 'AppVpc', { maxAzs: 2, natGateways: 1 });

await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: { ...BlocksPresets.production, vpc: { network: vpc } },
});
```

CDK Blocks handles:
- **Lambda placement** in private subnets (configurable via `subnets`)
- **VPC endpoint provisioning** based on which BBs are in scope (DynamoDB, S3, SSM, Secrets Manager, SQS, Bedrock, etc.)
- **Security group wiring** (e.g., CDK Blocks Lambda → endpoints on port 443)

### Bring Your Own VPC

For a shared or separately managed VPC, look it up by ID with `ec2.Vpc.fromLookup`.
`fromLookup` must be called inside a `Stack` scope (not the `App`) and the stack it
lives in needs an explicit `env` (account + region) so CDK can perform the lookup.
`BlocksStack.create` wires VPC placement during construction, so the VPC has to be
resolved before that call — host the lookup in a small sibling stack and pass the
resolved `IVpc` into `BlocksStack`:

```typescript
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

// fromLookup needs a Stack scope with an explicit env; this sibling stack is
// just a container for the lookup and holds no resources of its own.
const lookupStack = new cdk.Stack(app, `${stackName}-vpc-ref`, { env });
const sharedVpc = ec2.Vpc.fromLookup(lookupStack, 'SharedVpc', { vpcId: 'vpc-abc123' });

await BlocksStack.create(app, stackName, {
  ...,
  defaults: { ...BlocksPresets.production, vpc: { network: sharedVpc } },  // CDK Blocks provisions endpoints automatically
});
```

### Externally Managed Endpoints

If VPC endpoints are managed separately (e.g., in another stack or by another team):

```typescript
await BlocksStack.create(app, stackName, {
  ...,
  defaults: { ...BlocksPresets.production, vpc: { network: sharedVpc, provisionEndpoints: false } },
});
```

Your endpoints' security groups must then admit everything CDK Blocks places in the VPC:
the CDK Blocks Lambda security group, and the security group of any compute a BB
provisions itself and registers as an endpoint client (`endpointClientSecurityGroups`
in its VPC requirements). For each registered group, synth emits a
`blocks:vpc:endpoint-client-unadmitted` warning naming that security group by
construct path. Allow inbound 443 from that group on your endpoints' security
group. CDK Blocks cannot tell whether your endpoint already admits the group, so it
does not fail the synth. Until the rule exists, that compute cannot reach the
endpoints.

The warning keeps firing on every synth once you have added the rule, because CDK Blocks
still cannot see your endpoint's rules. Acknowledge it in your app, which covers
that scope and every scope under it:

```typescript
Annotations.of(app).acknowledgeWarning(
  'blocks:vpc:endpoint-client-unadmitted',
  'The interface endpoints admit the registered security groups on 443',
);
```

Pass the id exactly as above. The id the CDK CLI prints under the warning is
prefixed (`Annotation::blocks:vpc:endpoint-client-unadmitted`) and does not match
here.

### Endpoint IDs

The logical id of a Blocks-provisioned endpoint comes from its service's short
name (`VpcGws3...`, `VpcIflogs...`, `VpcIfssm...`), in a VPC you pass and in one
CDK Blocks creates. It changes only when the set of endpoints changes. A new
stack needs nothing.

### Keep the Endpoint IDs of a Deployed Stack

Earlier releases put a number in the ids that changes between synths (for example
`VpcGwcomamazonawsTokenAWSRegion13s3...`). A stack that was deployed with such ids
must keep them. Otherwise every deploy fails, because CloudFormation creates the new
endpoint while the old one still exists:

```text
CREATE_FAILED | AWS::EC2::VPCEndpoint | VpcGws34BFD4ACE
route table rtb-... already has a route with destination-prefix-list-id pl-...

CREATE_FAILED | AWS::EC2::VPCEndpoint | VpcIflogsC41AB1CD
private-dns-enabled cannot be set because there is already a conflicting DNS domain for logs....amazonaws.com in the VPC vpc-...
```

`npm run deploy` checks this before it deploys. When a deployed endpoint would get another
id and cause one of these errors, it stops and prints the entries for step 2, so you can skip step 1. It skips a stack
that it can't read with your credentials, a stack in another account, and a template
that is YAML or has no path metadata. `cdk deploy`, a `Pipeline` and `npm run sandbox`
don't check. Their synth reports the info `blocks:vpc:endpoint-ids` instead, which
`npm run sandbox` shows only when it prints the full CDK output.

The rollback leaves the deployed endpoints in place. Do these steps before you
deploy, or after such a failure. Stacks you can delete, such as a sandbox, don't
need them if you destroy and deploy them again. `npm run sandbox` normally deploys
without automatic rollback, so there a failure leaves the stack in a failed state
until you do.

**1. List the endpoints of each deployed stack.** Replace `my-app-prod` with the
name of the stack in CloudFormation. Run it once for each account and Region that
has the stack (`--profile`, `--region`). For a `BlocksBackend` in a nested stack, such
as in an Amplify Gen 2 app, use the name of the nested stack itself (see
[below](#a-blocksbackend-in-a-nested-stack)):

```bash
aws ec2 describe-vpc-endpoints \
  --filters Name=tag:aws:cloudformation:stack-name,Values=my-app-prod \
  --query "VpcEndpoints[].[VpcEndpointType,ServiceName,Tags[?Key=='aws:cloudformation:logical-id']|[0].Value]" \
  --output text
```

```text
Gateway    com.amazonaws.us-east-1.s3    VpcGwcomamazonawsTokenAWSRegion13s323FFB7BF
Interface  com.amazonaws.us-east-1.logs  VpcIfTokenTOKEN223TokenTOKEN222logsTokenTOKEN224B141DAAD
```

If every id already has the short form (`VpcGws3...`, `VpcIflogs...`), stop here.
Leave out endpoints your app creates itself.

**2. Give each endpoint its deployed id.** Add this to `index.cdk.ts`, with one
entry per line of the output. The key is `VpcGw` for a gateway endpoint or `VpcIf`
for an interface endpoint, plus the part of the service name after the region,
letters and digits only (`rds-data` becomes `VpcIfrdsdata`).

List each deployed stack under the CloudFormation name you used in step 1 (for a nested
stack, under the name of its top-level stack), because their ids differ. In a `cdk.Stage`, that name is `<stage id>-<stack id>`: stack
`my-app` in stage `prod` is `prod-my-app`. In a `Pipeline`, the stage id is
`<pipeline id>-<branch>-Stage-<stage name>`, so the name is for example
`Pipeline-main-Stage-prod-my-app`. A stack that isn't listed uses the short ids, and
synth prints the info `blocks:vpc:endpoint-ids`. That is right for a new stack, and
`cdk.Annotations.of(blocksStack).acknowledgeInfo('blocks:vpc:endpoint-ids')` hides it. For a
deployed stack, its name is missing or misspelled, and the deploy fails with the errors above.

With a VPC you pass:

```typescript
import * as cdk from 'aws-cdk-lib';

const blocksStack = await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: { ...BlocksPresets.production, vpc: { network: vpc } },
});

const deployedEndpointIds: Record<string, Record<string, string>> = {
  'my-app-prod': {
    VpcGws3: 'VpcGwcomamazonawsTokenAWSRegion13s323FFB7BF',
    VpcIflogs: 'VpcIfTokenTOKEN223TokenTOKEN222logsTokenTOKEN224B141DAAD',
  },
  'my-app-sandbox': {
    VpcGws3: 'VpcGwcomamazonawsTokenAWSRegion8s3180DEDEF',
    VpcIflogs: 'VpcIfTokenTOKEN218TokenTOKEN217logsTokenTOKEN2190B863EBC',
  },
};
const stackKey = blocksStack.stackName;
const endpointIds = deployedEndpointIds[stackKey];
for (const [id, logicalId] of Object.entries(endpointIds ?? {})) {
  const endpoint = blocksStack.node.tryFindChild(id)?.node.defaultChild as cdk.CfnResource | undefined;
  if (endpoint) endpoint.overrideLogicalId(logicalId);
  else console.warn(`WARNING ${stackKey} has no endpoint ${id}: check the key, or remove the entry`);
}
```

With a VPC that CDK Blocks creates, only the `create` call differs. Here too, add an
entry for every endpoint that step 1 printed:

```typescript
import * as cdk from 'aws-cdk-lib';

const blocksStack = await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: BlocksPresets.production,
});

const deployedEndpointIds: Record<string, Record<string, string>> = {
  'my-app-prod': {
    VpcGws3: 'VpcGwcomamazonawsTokenAWSRegion13s323FFB7BF',
    VpcGwdynamodb: 'VpcGwcomamazonawsTokenAWSRegion13dynamodb0FE8F19C',
  },
};
const stackKey = blocksStack.stackName;
const endpointIds = deployedEndpointIds[stackKey];
for (const [id, logicalId] of Object.entries(endpointIds ?? {})) {
  const endpoint = blocksStack.node.tryFindChild(id)?.node.defaultChild as cdk.CfnResource | undefined;
  if (endpoint) endpoint.overrideLogicalId(logicalId);
  else console.warn(`WARNING ${stackKey} has no endpoint ${id}: check the key, or remove the entry`);
}
```

Keep the `WARNING` prefix: without it, `npm run deploy` doesn't show the message.

#### A `BlocksBackend`

Call `tryFindChild` on the backend instead of the stack, and replace the `stackKey`
line with:

```typescript
let topStack = cdk.Stack.of(backend);
while (topStack.nestedStackParent) topStack = topStack.nestedStackParent;
const stackKey = topStack.stackName;
```

#### A `BlocksBackend` in a nested stack

CloudFormation generates the name of a nested stack at deploy, so the app can't look
it up at synth. The key is therefore the name of the top-level stack, which the code
above finds. Steps 1 and 2 use two different names:

- Step 1 needs the name of the nested stack, because the endpoints carry that one.
  With the name of the top-level stack, it doesn't print them. List the nested stacks:

  ```bash
  aws cloudformation list-stack-resources --stack-name my-app-prod \
    --query "StackResourceSummaries[?ResourceType=='AWS::CloudFormation::Stack'].PhysicalResourceId" \
    --output text
  ```

  Each result is an ARN. The name is the part between `:stack/` and the next `/`.
- The keys in step 2 are the name of the top-level stack, such as `'my-app-prod'`.

In an app from the Amplify template, the backend is `blocks` in
`cdk-blocks/index.cdk.ts`, and the top-level stack is the one Amplify creates for the
branch or sandbox. Add the code after `BlocksBackend.create()`.

#### Several backends

Each `BlocksBackend` has its own endpoints. With more than one under the same
top-level stack, print the construct path of every endpoint in the deployed template.
For a nested stack, use its own name here too:

```bash
aws cloudformation get-template --stack-name my-app-prod --query TemplateBody --output json |
  node -e 'const { Resources } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    for (const [id, r] of Object.entries(Resources))
      if (r.Type === "AWS::EC2::VPCEndpoint") console.log(id, r.Metadata?.["aws:cdk:path"]);'
```

The part before `/VpcGw...` or `/VpcIf...` is the path of the backend, such as
`my-app-prod/Orders`. End every key with `/` and that path, such as
`'my-app-prod/my-app-prod/Orders'`. Run everything after the table once per backend,
with this `stackKey`:

```typescript
const stackKey = `${topStack.stackName}/${backend.node.path}`;
```

The command needs a JSON template, which `cdk deploy` uploads by default. If it stops
with a `TypeError`, the template is YAML: read `aws:cdk:path` in it yourself. If it
prints `undefined`, the app turned path metadata off. Then use the start of the logical
id (`OrdersVpcGw...`) only if it is different for every backend, or the endpoint's
`VpcId` if each backend has its own VPC. Otherwise the endpoints can't be told apart:
don't deploy a mapping you can't confirm.

#### The same stack name in several accounts or Regions

If stacks with the same name are deployed to several accounts or Regions, their
ids differ too. Start the keys with the account and Region, such as
`'111122223333/us-east-1/my-app-prod'` (with several backends, still followed by `/`
and the path), and use this `stackKey` (with a `BlocksBackend`, read `topStack`
instead of `blocksStack`):

```typescript
const stackKey = `${blocksStack.account}/${blocksStack.region}/${blocksStack.stackName}`;
```

This needs an `env` with both values on the stack. Without one, `account` and
`region` are tokens and no key matches. If you deploy the stack directly with the
CDK CLI, use `process.env.CDK_DEFAULT_ACCOUNT` and `process.env.CDK_DEFAULT_REGION`
in the key instead: they are the account and Region of your credentials.

Don't use those two variables in a `Pipeline`: they can name another environment.
Set `env` on the stage, and with a `stageFactory` also pass `stageConfig.env` to the
stack (see the
[pipeline README](https://github.com/aws/cdk-blocks/blob/main/packages/pipeline/README.md#usage)).

#### Step 3, for every app

**3. Deploy.** The endpoints are not replaced.

If synth prints the info `blocks:vpc:endpoint-ids` for a stack that is already deployed,
stop and correct its name in the table. Synth prints `has no endpoint` for an entry it
did not apply:

- The key is wrong. The endpoint then gets its short id, and the deploy fails with
  one of the errors above. Correct the key.
- CDK Blocks no longer creates that endpoint, for example because you removed the
  last block that needs it. CloudFormation deletes the endpoint on this deploy.
  Remove the entry.

Keep the other entries for as long as the stack exists. Without them the ids
change again, and the deploy fails in the same way.

The endpoint security group and its rules keep their ids. If your app adds its own
constructs inside an endpoint construct, their ids contain the endpoint's id and
change too. CloudFormation then replaces those resources, unless you override
their ids in the same way.

### Database in a VPC

`Database` and `DatabaseCluster` create nothing in the VPC and need no VPC
endpoint. The app reaches the cluster over the cluster's public endpoint, so the
CDK Blocks runtime must be placed in subnets with an outbound route: the default
`PRIVATE_WITH_EGRESS` selection, or public subnets. Synth fails when the selected
subnets have no egress route, and emits a `blocks:vpc:egress-unverified` warning
when CDK Blocks cannot determine whether they have one (for example, an imported VPC
whose subnets are not known at synth).

## Configuration Options

```typescript
interface BlocksVpcOptions {
  /** The VPC to place Lambdas and VPC-resident resources into. */
  network: ec2.IVpc;

  /**
   * Subnet selection for Lambda and all CDK Blocks-managed compute placement.
   * Any subnets you select must belong to `network`; this is not validated at
   * synth (CDK can't check an imported subnet), so a mismatch surfaces as a
   * CloudFormation error at deploy.
   * @default { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }
   */
  subnets?: ec2.SubnetSelection;

  /**
   * Whether to auto-provision VPC endpoints based on BB registrations.
   * Set to `false` to disable (e.g., when using a shared VPC that already has endpoints).
   * @default true
   */
  provisionEndpoints?: boolean;
}
```

## Further Reading

See [VPC-DESIGN.md](./VPC-DESIGN.md) for detailed implementation design, including per-BB endpoint declarations, the internal finalization process, and testing strategy.
