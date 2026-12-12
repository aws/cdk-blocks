# EksCompute design

`EksCompute` follows the container compute (`bb-container-compute`, see its DESIGN.md) and differs only where Kubernetes needs it.

## Cluster

- **One cluster per backend**, created on the backend root the first time an `EksCompute` is constructed, with fixed construct IDs (`BlocksEksCluster`), so every EKS compute shares it in any construction order.
- **In the backend's VPC.** It uses the same VPC context as the container compute: the app's `defaults.vpc`, or the VPC AWS CDK Blocks derives. Pods therefore share the VPC with ECS tasks, in-VPC Lambdas and `Database`, and a later internal load balancer can reach them.
- **EKS Auto Mode** (`aws-eks-v2`, `system` and `general-purpose` node pools). AWS runs the nodes, the Pod Identity agent and the load balancing integration, which is the closest match to Fargate.
- **Private API endpoint.** With private subnets in the VPC, the kubectl provider Lambda runs in them to reach it.
- **Kubernetes 1.35**, with the matching `@aws-cdk/lambda-layer-kubectl-v35` layer. Bump both together, one minor version at a time.
- **Trust policies.** The cluster role trusts `eks.amazonaws.com` limited by `aws:SourceAccount` and `aws:SourceArn` (clusters in this account and region) on both its `sts:AssumeRole` and `sts:TagSession` statements. The Auto Mode node role trusts `ec2.amazonaws.com` without a condition, because EC2 assumes it through an instance profile and sends neither key; core's service-principal trust check accepts EC2 only on a role an `AWS::EKS::Cluster` names as its node role.

## Workload

- **Namespace `cdk-blocks`**, one per cluster. Each compute gets a service account and a Deployment named after its `fullId` (a DNS label of at most 63 characters, with a hash when cut).
- **Same code and image.** The pods run the digest-pinned stock Node image both container-based computes share (or the compute's `image`), with the shared bootstrap as the command. Both come from core (`@aws-cdk-blocks/core/cdk/internal`, `src/cdk/container-code`), so this package does not depend on the container compute. The default image runs as its `node` user (uid/gid 1000).
- **Environment.** The pods get the same variables a container task gets, plus `AWS_REGION`, which ECS sets for a task and Kubernetes does not. The environment is rendered at synth, so `setEnv` after construction is included.
- **Ordering.** The Deployment depends on the namespace, on its Pod Identity association (the agent reads it when a pod starts) and on the deployment of `blocks-config.json`.
- **Sizing.** `cpu` (vCPUs) and `memoryMiB` are both the pod's request and limit. `replicas` is fixed until scaling lands.

## Identity

The pods run as the shared execution role through EKS Pod Identity: the role trusts `pods.eks.amazonaws.com` for `sts:AssumeRole` and `sts:TagSession`, limited by `aws:SourceAccount` and `aws:SourceArn` to clusters in this account and region, and one `AWS::EKS::PodIdentityAssociation` per compute maps its service account onto the role. The container bootstrap sends the Pod Identity token (`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`) to the credentials endpoint.

## Jobs

The pods run the container runtime in worker mode (`BLOCKS_SERVICE_MODE=worker`, `BLOCKS_COMPUTE_ID`), so an AsyncJob or CronJob on this compute is drained by an owner-matched poller in the pods. `registerOwnedQueue` collects the queues for queue-depth scaling later.

## API namespaces

- **One internal load balancer for every EKS compute** in the backend, from core's per-compute-kind factory (`getOrCreateApiLoadBalancer`, ID `BlocksEksApiLoadBalancer`), in the backend's VPC next to the container compute's. One listener on port 10000 and a path rule per namespace (`addApiRoute`), so rule priorities and collisions work as for containers. The API Gateway VPC link (one per VPC) and CloudFront's VPC origins (one per load balancer) reach it with no change.
- **A target group per compute** of pod IPs on 8080, health-checked on the readiness port 8081. It carries the `eks:eks-cluster-name` tag, which Auto Mode's load-balancing permissions require.
- **Registration through Auto Mode's `TargetGroupBinding`** (`eks.amazonaws.com/v1`, `targetType: ip`) on a `ClusterIP` Service for the Deployment. No Ingress and no AWS Load Balancer Controller: CDK owns the load balancer, so its ARN is known at synth and no public load balancer or origin secret is needed. The binding depends on the listener rule.
- **Security group.** The load balancer may reach the cluster security group, which Auto Mode nodes and their pods use, on 8080–8081. The rule is set in CDK rather than in the binding's `networking` field.
- A compute with `replicas: 0` that serves API namespaces fails synth.
- **To verify on a live cluster:** Auto Mode deletes a bound target group when the binding or the cluster is deleted. Teardown order and a CloudFormation update that replaces the target group need an end-to-end run.

## Scaling

- **The container compute's option and rules.** `scaling` is the same `ContainerScaling` a container compute takes, checked by the same core rules (`validateScaling`, `assertSafeScaleToZero`) and with the same defaults (`resolveScalingSignals`: queue depth for a compute that drains AsyncJob queues, CPU otherwise, both when it also serves API traffic). `replicas` and `scaling` are mutually exclusive.
- **KEDA** applies it: one `ScaledObject` per compute with `minReplicaCount`/`maxReplicaCount` from the bounds. A scaling Deployment declares no `replicas`, so a redeploy doesn't reset the scaled count.
  - `cpu` and `memory` become KEDA's `cpu` and `memory` triggers on the pods' requests. They need metrics-server, which is added as the EKS `metrics-server` add-on when used.
  - `queue-depth` becomes an `aws-sqs-queue` trigger per owned queue, with `scaleOnInFlight`, so scale-in waits for running jobs. Each queue is its own trigger, so `backlogPerInstance` applies per queue rather than to their sum as on ECS. KEDA's HPA follows the trigger that asks for the most pods, so a compute that also serves API traffic keeps its CPU-driven pods while its queues are empty.
  - Scale to zero needs no extra policy: KEDA's SQS trigger wakes the Deployment when a message waits.
- **Installed once per cluster:** KEDA 2.21 from its Helm chart in the `keda` namespace (tested by KEDA on Kubernetes 1.34–1.36), waited on, so ScaledObjects apply against its CRDs. KEDA's operator reads queue attributes with its own role (`sts:AssumeRole`, `sts:TagSession` from `pods.eks.amazonaws.com`, limited to this account and region) through a Pod Identity association on `keda/keda-operator`, created before the chart. Each scaling compute grants that role `sqs:GetQueueAttributes` on its own queues. The `TriggerAuthentication` uses `provider: aws` with `identityOwner: keda`.

## Not yet
- Logs, traces and dashboard widgets.
