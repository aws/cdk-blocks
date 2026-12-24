# EksCompute design

`EksCompute` follows the container compute (`bb-container-compute`, see its DESIGN.md) and differs only where Kubernetes needs it.

## Cluster

- **One cluster per backend**, created on the backend root the first time an `EksCompute` is constructed, with fixed construct IDs (`BlocksEksCluster`), so every EKS compute shares it in any construction order.
- **In the backend's VPC.** It uses the same VPC context as the container compute: the app's `defaults.vpc`, or the VPC AWS CDK Blocks derives. Pods therefore share the VPC with ECS tasks, in-VPC Lambdas and `Database`, and a later internal load balancer can reach them.
- **EKS Auto Mode** (`aws-eks-v2`, `system` and `general-purpose` node pools). AWS runs the nodes, the Pod Identity agent and the load balancing integration, which is the closest match to Fargate.
- **Private API endpoint.** With private subnets in the VPC, the kubectl provider Lambda runs in them to reach it.
- **Kubernetes 1.35**, with the matching `@aws-cdk/lambda-layer-kubectl-v35` layer. Bump both together, one minor version at a time.
- **Its own cluster role.** The compute creates the cluster role, with the cluster policy and Auto Mode's four managed policies, and hands the construct an immutable reference to it, so the construct adds no unconditioned trust statement of its own.
- **L1 resources from `aws-cdk-lib/aws-eks`.** `aws-eks-v2` exports its L1s (`CfnPodIdentityAssociation`, `CfnAddon`) only from `aws-cdk-lib` 2.268.0, above this package's peer floor (`^2.257.0`), so they are imported from `aws-eks`.
- **Trust policies.** The cluster role trusts `eks.amazonaws.com` limited by `aws:SourceAccount` and `aws:SourceArn` (clusters in this account and region) on its one `sts:AssumeRole` and `sts:TagSession` statement. The Auto Mode node role trusts `ec2.amazonaws.com` without a condition, because EC2 assumes it through an instance profile and sends neither key; core's service-principal trust check accepts EC2 only on a role an `AWS::EKS::Cluster` names as its node role.

## Workload

- **Namespace `cdk-blocks`**, one per cluster. Each compute gets a service account and a Deployment named after its `fullId` (a DNS label of at most 63 characters, with a hash when cut). Two IDs that map to one name, such as `Worker` and `worker`, fail synth, since they would share one service account, Deployment and Pod Identity association.
- **Same code and image.** The pods run the digest-pinned stock Node image both container-based computes share (or the compute's `image`), with the shared bootstrap as the command. Both come from core (`@aws-cdk-blocks/core/cdk/internal`, `src/cdk/container-code`), so this package does not depend on the container compute. The default image runs as its `node` user (uid/gid 1000).
- **Environment.** The pods get the same variables a container task gets, plus `AWS_REGION`, which ECS sets for a task and Kubernetes does not. The environment is rendered at synth, so `setEnv` after construction is included.
- **Ordering.** The Deployment depends on the namespace, on its Pod Identity association (the agent reads it when a pod starts), on the deployment of `blocks-config.json`, and on the VPC's interface endpoints and the rule that admits the pods to them.
- **Config changes.** The backend reads `blocks-config.json` only at startup, so the pod template carries a revision of it in the `cdk-blocks.aws/config-revision` annotation: a hash of every registered entry, not the values, which stay in the private S3 object. A value that is a deploy-time token is hashed by its CloudFormation expression. Changing any config value changes the template, and Kubernetes rolls out new pods.
- **Endpoints.** Auto Mode nodes, and so the pods, use the cluster security group. It is registered as an endpoint client, so the interface endpoints (SQS, CloudWatch Logs and the rest) admit it on 443.
- **Architecture.** The built-in `general-purpose` node pool runs amd64 nodes only, so the pods select `kubernetes.io/arch: amd64`. A custom `image` must be built for linux/amd64.
- **Sizing.** `cpu` (vCPUs) and `memoryMiB` are both the pod's request and limit. `replicas` is fixed until scaling lands.

## Identity

The pods run as the shared execution role through EKS Pod Identity: the role trusts `pods.eks.amazonaws.com` for `sts:AssumeRole` and `sts:TagSession`, limited by `aws:SourceAccount` and `aws:SourceArn` to clusters in this account and region, and one `AWS::EKS::PodIdentityAssociation` per compute maps its service account onto the role. The container bootstrap sends the Pod Identity token (`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`) to the credentials endpoint.

## Jobs

The pods run the container runtime in worker mode (`BLOCKS_SERVICE_MODE=worker`, `BLOCKS_COMPUTE_ID`), so an AsyncJob or CronJob on this compute is drained by an owner-matched poller in the pods. `registerOwnedQueue` collects the queues for queue-depth scaling later.

## Not yet

- API namespaces: an internal load balancer per compute kind from core, an IP target group, and an Auto Mode `TargetGroupBinding` (`eks.amazonaws.com/v1`).
- Scaling (CPU and queue depth).
- Logs, traces and dashboard widgets.
