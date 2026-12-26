# VPC Support — Design

> **Status:** Implemented

---

**Package:** `@aws-cdk-blocks/core` (CDK-level option)
**AWS Services:** Amazon VPC, EC2 (subnets, NAT gateways, security groups, VPC endpoints)

---

## Purpose

Place an AWS CDK Blocks application in a VPC with a single prop on `BlocksStack`/`BlocksBackend`. The framework handles Lambda placement, endpoint provisioning (based on BB requirements), and security group wiring.

---

## API Surface

### BlocksVpcOptions

```typescript
interface BlocksVpcOptions {
  /** The VPC to place Lambdas and VPC-resident resources into. */
  network: ec2.IVpc;

  /**
   * Subnet selection for Lambda and all CDK Blocks-managed compute placement.
   * @default { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }
   */
  subnets?: ec2.SubnetSelection;

  /**
   * Whether to auto-provision VPC endpoints based on BB registrations.
   * Set to `false` to disable (e.g., when using a shared VPC that already has endpoints).
   * @default true
   */
  provisionEndpoints?: boolean;

  /**
   * Derive the endpoint logical ids from each service's short name, so they
   * change only when the set of endpoints changes. Recommended for new apps;
   * leave it off on a stack that already has Blocks-provisioned endpoints
   * (see VPC.md, "Stable Endpoint IDs").
   * @default false
   */
  stableEndpointIds?: boolean;
}
```

### Customer Usage

```typescript
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

const vpc = new ec2.Vpc(app, 'AppVpc', { maxAzs: 2, natGateways: 1 });

// Simplest: pass VPC, CDK Blocks provisions endpoints automatically
await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: { ...BlocksPresets.production, vpc: { network: vpc } },
});

// Bring existing VPC with pre-provisioned endpoints.
// fromLookup must be called inside a Stack scope (not the App) and that stack
// needs an explicit env; host the lookup in a sibling stack and pass the
// resolved IVpc into BlocksStack.
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const lookupStack = new cdk.Stack(app, `${stackName}-vpc-ref`, { env });
const sharedVpc = ec2.Vpc.fromLookup(lookupStack, 'SharedVpc', { vpcId: 'vpc-abc123' });
await BlocksStack.create(app, stackName, {
  backendHandlerPath: join(__dirname, 'index.handler.ts'),
  backendCDKPath: join(__dirname, 'index.ts'),
  defaults: { ...BlocksPresets.production, vpc: { network: sharedVpc, provisionEndpoints: false } },
});
```

---

## BB Endpoint Registration

Each Building Block declares what it needs from the VPC by passing a plain
`VpcRequirements` object into the `BuildingBlockScope` constructor. The base
class registers it in a per-stack requirements registry
(`vpc-requirements-registry.ts`); `finalizeVpc` reads the registry at
finalization, deduplicates, and provisions.

### Registration API

```typescript
// A BB passes its requirements to the BuildingBlockScope constructor:
super(id, { parent: scope, vpc: { gatewayEndpoints: [ec2.GatewayVpcEndpointAwsService.DYNAMODB] } });

interface VpcRequirements {
  gatewayEndpoints?: ec2.GatewayVpcEndpointAwsService[];
  interfaceEndpoints?: ec2.InterfaceVpcEndpointAwsService[];
  /** The BB cannot function without a VPC; when set and no VPC was provided,
   *  the framework lazily derives a default one. */
  requiresVpc?: boolean;
  /** The BB's parent runtime (shared Lambda) must have outbound egress;
   *  validated at synth against the runtime's resolved placement, fails the
   *  build on a mismatch. */
  requiresEgress?: boolean;
  /** Security groups of compute the BB provisions itself that must reach the
   *  CDK Blocks-managed interface endpoints; the framework admits each on the
   *  endpoint security group (443). Registered after the BB builds them. */
  endpointClientSecurityGroups?: ec2.ISecurityGroup[];
  /** Constructs that must not be created before those security groups can reach
   *  the endpoints; `finalizeVpc` orders each after the endpoints and the rule. */
  endpointClientDependents?: IConstruct[];
}
```

The last two fields name resources the BB builds itself, so they usually cannot
go in the `BuildingBlockScope` constructor call: that registration runs before
the BB has built anything. The BB declares them in a second call once they
exist, with `registerVpcRequirements` from `@aws-cdk-blocks/core/cdk/internal`,
which carries no backward-compatibility guarantee unlike the `VpcRequirements`
type itself. Registrations accumulate, so the second call adds to the first.

### Per-BB Declarations

| Building Block | VPC requirements |
|----------------|--------------------------------|
| bb-kv-store | `{ gatewayEndpoints: [DYNAMODB] }` |
| bb-file-bucket | `{ gatewayEndpoints: [S3] }` |
| bb-async-job | `{ interfaceEndpoints: [SQS] }` |
| bb-agent | `{ interfaceEndpoints: [BEDROCK_RUNTIME] }` |
| bb-knowledge-base | `{ interfaceEndpoints: [BEDROCK_RUNTIME] }` |
| bb-email-client | `{ interfaceEndpoints: [SES] }` |
| bb-app-setting | `{ interfaceEndpoints: [SSM] }` |
| bb-realtime | `{ interfaceEndpoints: [APIGATEWAY] }` |
| bb-auth | `{ interfaceEndpoints: [SSM] }` |
| bb-database | `{ requiresEgress: true }` on a `DatabaseCluster` and on a `Database` that owns its cluster (the cluster is reached over its public endpoint, so the Lambda needs egress); `{}` on a `Database` attached to a shared `DatabaseCluster`; `{ interfaceEndpoints: [SECRETS_MANAGER, RDS_DATA] }` on a `LegacyDatabaseCluster` |
| bb-secret | `{ interfaceEndpoints: [SECRETS_MANAGER] }` |
| bb-container-compute | `{ requiresVpc: true, requiresEgress: true, interfaceEndpoints: [CLOUDWATCH_LOGS] }`, registered with `registerVpcRequirements` |
| bb-compute | `{}` |

> The SSM interface endpoint flows from BB requirements (AppSetting and `Auth`),
> so an app that uses neither gets no SSM endpoint.

### Always-Added Endpoints

The framework always adds these when `provisionEndpoints !== false`, regardless of BB declarations:

- **S3** (gateway) — free, route-table only; used to pull config/secrets/migrations at cold start

SSM is *not* in this list — it is provisioned only when a BB in scope declares it (AppSetting, the auth BBs).

### CloudWatch Logs Endpoint

Lambda's own log delivery (stdout, stderr and the platform's START/END/REPORT lines) doesn't use the function's VPC network. AWS's Lambda networking talk says all traffic of a VPC-attached function goes through the VPC ["Except for default logging, which is sent from the Lambda runtime directly to Amazon CloudWatch Logs"](https://d1.awsstatic.com/events/reinvent/2020/AWS_Lambda_networking_best_practices_SVS312.pdf) (slide 27). A live test agrees: a function in a subnet with only the VPC-local route, with no NAT gateway, internet gateway or endpoint and with no security group egress, could not connect to the CloudWatch Logs API, yet all its log lines arrived.

`finalizeVpc` therefore adds the **CloudWatch Logs** (interface) endpoint for two other reasons:

- **A block declares it.** `bb-container-compute` does, because [Fargate's log driver uses the task's network interface](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html).
- **The runtime's subnets have no proven route out.** Code in the function that calls the CloudWatch Logs API uses the VPC network. Without a route, the [Lambda Insights extension](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Lambda-Insights-Troubleshooting.html) loses its metrics with no error at synth. The route is proven only when the app creates the VPC and every selected subnet has a `0.0.0.0/0` route to a NAT gateway in the construct tree. The subnet type is not proof: `fromVpcAttributes` takes `privateSubnetIds` as given, a tag can set the type `fromLookup` reports, and `new ec2.Vpc` accepts `PRIVATE_WITH_EGRESS` subnets with `natGateways: 0`. So imported VPCs, isolated and public subnets, NAT instances and transit gateways keep the endpoint.

With no interface endpoint to create, `finalizeVpc` creates no endpoint security group either.

### Collection and Provisioning

After all BBs are constructed, `finalizeVpc` reads the registry, collects all registered gateway and interface endpoints, deduplicates by service name, and provisions them on the VPC. Each endpoint's construct id is `VpcGw`/`VpcIf` plus the alphanumerics of the service's full name by default; that name embeds CDK token sequence numbers, so the id can shift between synths. With `stableEndpointIds: true` the id comes from the service short name instead (`VpcGws3`, `VpcIflogs`), and the dedup key is the service name with its tokens removed, so two services that map to the same id fail synth with a duplicate construct id rather than one being skipped. It is opt-in because switching an existing stack replaces its endpoints, and that update fails (see VPC.md). Gateway endpoints are free; interface endpoints cost ~$7.20/month/AZ.

---

## Internal VPC Context

```typescript
interface VpcContext {
  readonly vpc: ec2.IVpc;
  readonly computeSecurityGroup: ec2.ISecurityGroup;
  readonly computeSubnets: ec2.SubnetSelection;
  selectSubnets(role: SubnetRole): ec2.SubnetSelection;
}
```

Set on the scope during `initializeVpc()`. Blocks that place their own resources in the VPC, such as `bb-lambda-compute` and `bb-container-compute`, read this via `getVpcContext(scope)` to discover the shared VPC and select subnets.

---

## Testing Strategy

### Persistent Test VPC (Bare Minimum)

The persistent test VPC stack (`test-infra/vpc-test-stack.ts`) contains only:

- VPC with public / private / isolated subnets (2 AZs)
- 1 NAT gateway
- VPC ID output

No pre-provisioned endpoints. No Aurora cluster. No security groups beyond defaults.

The test app provisions its own endpoints via `provisionEndpoints: true`, testing the real auto-detection path end-to-end.

### Test App Structure

```
test-apps/vpc-smoke/
├── cdk-blocks/
│   ├── index.ts          # Instantiates KVStore, FileBucket, AsyncJob, AppSetting, Realtime, Auth, Database, Logger, Metrics, Tracer
│   ├── index.cdk.ts      # Looks up persistent test VPC, passes vpc: { network: vpc, provisionEndpoints: true }
│   └── index.handler.ts  # Re-exports BB instances
└── package.json
```

---

## Phased Implementation

### Phase 1: CDK-level VPC (implemented)

- `vpc` prop on `BlocksStack` / `BlocksBackend`
- `VpcRequirements` passed into the `BuildingBlockScope` constructor, collected in a per-stack registry
- Per-BB endpoint declarations in each BB's CDK constructor
- Finalization: collect + deduplicate + provision endpoints
- Lambda placement in private subnets + security group
- `BlocksVpcOptions`: `{ network, subnets?, provisionEndpoints?, stableEndpointIds? }`

### Phase 2: Per-handler VPC (after configurable compute)

- `VpcNetwork` Building Block
- `network` option on individual compute targets
- Per-handler scope tree walks for requirement collection
