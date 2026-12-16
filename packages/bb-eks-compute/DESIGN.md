# EksCompute design

`EksCompute` backs `Compute({ type: 'kubernetes' })`, so its `type` is `'kubernetes'`. It follows the container compute (`bb-container-compute`, see its DESIGN.md) and differs only where Kubernetes needs it. Local dev treats it as a long-running compute, as it does a container.

## Cluster

- **One cluster per backend**, created on the backend root the first time an `EksCompute` is constructed, with fixed construct IDs (`BlocksEksCluster`), so every EKS compute shares it in any construction order.
- **In the backend's VPC.** It uses the same VPC context as the container compute: the app's `defaults.vpc`, or the VPC AWS CDK Blocks derives. Pods therefore share the VPC with ECS tasks, in-VPC Lambdas and `Database`, and a later internal load balancer can reach them.
- **EKS Auto Mode** (`aws-eks-v2`, `system` and `general-purpose` node pools). AWS runs the nodes, the Pod Identity agent and the load balancing integration, which is the closest match to Fargate.
- **Private API endpoint.** With private subnets in the VPC, the kubectl provider Lambda runs in them to reach it.
- **Kubernetes 1.35**, with the matching `@aws-cdk/lambda-layer-kubectl-v35` layer. Bump both together, one minor version at a time.
- **Its own cluster role.** The compute creates the cluster role, with the cluster policy and Auto Mode's four managed policies, and hands the construct an immutable reference to it, so the construct adds no unconditioned trust statement of its own.
- **L1 resources from `aws-cdk-lib/aws-eks`.** `aws-eks-v2` exports its L1s (`CfnPodIdentityAssociation`, `CfnAddon`) only from `aws-cdk-lib` 2.268.0, above this package's peer floor (`^2.257.0`), so they are imported from `aws-eks`.
- **The kubectl layer is an optional peer dependency.** The package holds about 36 MB of binaries, so it is not a dependency of every app that installs AWS CDK Blocks. `EksCompute` loads it with `require` only when it creates the cluster, and throws an error naming `npm install --save-dev @aws-cdk/lambda-layer-kubectl-v35` when it is missing.
- **Trust policies.** The cluster role trusts `eks.amazonaws.com` limited by `aws:SourceAccount` and `aws:SourceArn` (clusters in this account and region) on its one `sts:AssumeRole` and `sts:TagSession` statement. The Auto Mode node role trusts `ec2.amazonaws.com` without a condition, because EC2 assumes it through an instance profile and sends neither key; core's service-principal trust check accepts EC2 only on a role an `AWS::EKS::Cluster` names as its node role.

## Workload

- **Namespace `cdk-blocks`**, one per cluster. Each compute gets a service account and a Deployment named after its `fullId` (a DNS label of at most 63 characters, with a hash when cut). Two IDs that map to one name, such as `Worker` and `worker`, fail synth, since they would share one service account, Deployment and Pod Identity association.
- **Same code and image.** The pods run the digest-pinned stock Node image both container-based computes share (or the compute's `image`), with the shared bootstrap as the command. Both come from core (`@aws-cdk-blocks/core/cdk/internal`, `src/cdk/container-code`), so this package does not depend on the container compute. The default image runs as its `node` user (uid/gid 1000).
- **Environment.** The pods get the same variables a container task gets, plus `AWS_REGION`, which ECS sets for a task and Kubernetes does not. The environment is rendered at synth, so `setEnv` after construction is included.
- **Ordering.** The Deployment depends on the namespace, on its Pod Identity association (the agent reads it when a pod starts), on the deployment of `blocks-config.json`, and on the VPC's interface endpoints and the rule that admits the pods to them.
- **Config changes.** The backend reads `blocks-config.json` only at startup, so the pod template carries a revision of it in the `cdk-blocks.aws/config-revision` annotation: a hash of every registered entry, not the values, which stay in the private S3 object. A value that is a deploy-time token is hashed by its CloudFormation expression. Changing any config value changes the template, and Kubernetes rolls out new pods.
- **Endpoints.** Auto Mode nodes, and so the pods, use the cluster security group. It is registered as an endpoint client, so the interface endpoints (SQS, CloudWatch Logs and the rest) admit it on 443.
- **Architecture.** The built-in `general-purpose` node pool runs amd64 nodes only, so the pods select `kubernetes.io/arch: amd64`. A custom `image` must be built for linux/amd64.
- **Sizing.** `cpu` (vCPUs) and `memoryMiB` are both the pod's request and limit. The Deployment manifest never states `replicas`: a `KubernetesPatch` after it sets the fixed count, or the scaling minimum when KEDA has no trigger. If the manifest stated it, `kubectl apply` would remove the field when the compute moved to KEDA and reset the Deployment to one pod; with a patch, only the patch resource goes away (its restore patch is empty) and the running count carries over to the HPA.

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
- **Rollouts.** An API pod has a readiness probe on 8081, which the runtime opens once the backend has loaded. The Deployment rolls with `maxUnavailable: 0`, `maxSurge: 1` and `minReadySeconds: 30`, longer than the target group takes to mark a new pod healthy (two 10-second checks plus registration), so the old pod keeps serving until then. A stopping pod sleeps 10 seconds in `preStop`, so the load balancer deregisters it before the runtime closes.
- **Only the load balancer reaches the API port.** The runtime trusts the headers the front door stamps, which holds only for traffic that came through the load balancer. Pods share the cluster security group with the load balancer's targets, so a security group rule can't tell them apart. The cluster turns on Auto Mode's network policy controller (the `amazon-vpc-cni` ConfigMap), and each API compute gets an Admin-tier `ClusterNetworkPolicy` that denies port 8080 to every pod, plus a `NetworkPolicy` that admits everything else. The pods start after both exist.
- **To verify on a live cluster:** Auto Mode deletes a bound target group when the binding or the cluster is deleted. Teardown order and a CloudFormation update that replaces the target group need an end-to-end run.

## Scaling

- **The container compute's option and rules.** `scaling` is the same `ContainerScaling` a container compute takes, checked by the same core rules (`validateScaling`, `assertSafeScaleToZero`) and with the same defaults (`resolveScalingSignals`: queue depth for a compute that drains AsyncJob queues, CPU otherwise, both when it also serves API traffic). `replicas` and `scaling` are mutually exclusive.
- **KEDA** applies it: one `ScaledObject` per compute with `minReplicaCount`/`maxReplicaCount` from the bounds. A redeploy doesn't reset the scaled count, since the manifest has no `replicas` (see Sizing). A strategy with no trigger to follow (an empty list, or queue depth on a compute with no queues) creates no `ScaledObject`, and the count is patched to `minInstances`; at a minimum of 0 that fails synth, as nothing would start a pod. KEDA's HPA is named after the workload (KEDA's default `keda-hpa-<name>` can pass 63 characters).
  - `cpu` and `memory` become KEDA's `cpu` and `memory` triggers on the pods' requests. They need metrics-server, which is added as the EKS `metrics-server` add-on when used.
  - `queue-depth` becomes an `aws-sqs-queue` trigger per owned queue, with `scaleOnInFlight`, so running jobs count toward the pods a queue needs. Each queue is its own trigger, so `backlogPerInstance` applies per queue rather than to their sum as on ECS. KEDA's HPA follows the trigger that asks for the most pods, so a compute that also serves API traffic keeps its CPU-driven pods while its queues are empty.
  - Scale to zero needs no extra policy: KEDA's SQS trigger wakes the Deployment when a message waits.
- **Scale-in and running jobs.** KEDA divides the queue's messages, in flight included, by `backlogPerInstance`, so a burst that is mostly running can still scale in. The HPA removes at most one pod a minute, after five minutes at the lower count. A removed pod stops polling and finishes its in-flight jobs for up to 110 seconds (the drain grace inside the 120-second termination grace period), as a stopping ECS task does; a job that runs longer is stopped and SQS delivers it again after its visibility timeout.
- **Health.** An API pod has a readiness probe (see API namespaces). A pod that only runs jobs opens no readiness port, so it has no probe. Kubernetes restarts a container that exits, but nothing detects one that hangs; a liveness endpoint in the runtime would be needed for that.
- **Installed once per cluster:** KEDA 2.21 from its Helm chart in the `keda` namespace (tested by KEDA on Kubernetes 1.34–1.36), waited on, so ScaledObjects apply against its CRDs. KEDA's operator reads queue attributes with its own role (`sts:AssumeRole`, `sts:TagSession` from `pods.eks.amazonaws.com`, limited to this account and region) through a Pod Identity association on `keda/keda-operator`, created before the chart. Each scaling compute grants that role `sqs:GetQueueAttributes` on the queues its queue-depth triggers read. The `TriggerAuthentication` uses `provider: aws` with `identityOwner: keda`.

## Observability

- **Container logs and pod metrics** come from the Amazon CloudWatch Observability add-on (`amazon-cloudwatch-observability`), installed with the cluster. Its Fluent Bit ships every container's output to `/aws/containerinsights/<cluster>/application`, and its agent publishes Container Insights metrics in the `ContainerInsights` namespace.
  - The log group is created first, with the stack's `defaults.logRetention`, so the add-on writes to it rather than creating one that never expires. So are the `dataplane`, `host` and `performance` groups the add-on also writes, and all four are removed with the stack. It is one log group per cluster, not per compute as on ECS; a compute's widgets filter it by namespace and pod name.
  - The agent's role (`CloudWatchAgentServerPolicy`) is reached through the add-on's Pod Identity association on `cloudwatch-agent`, and trusts `pods.eks.amazonaws.com` limited to this account and region.
  - Application Signals, OTLP and the Prometheus monitor are off.
- **Dashboard section:** pod CPU and memory utilization of the pod's limit (`pod_*_utilization_over_pod_limit`, since the plain metrics divide by the node's capacity) and container restarts (Container Insights, `PodName` = the Deployment's name), the API widgets once a namespace path is routed here (requests, 5xx, p99 latency, healthy pods), and recent errors from the compute's own pods (pod names matched as `<name>-<ReplicaSet hash>-<id>`, so a workload whose name starts with this one's isn't included) plus the cluster log group's volume.
- **Tracing** is a no-op, as on the container compute.
- Every role the compute creates carries `defaults.permissionsBoundary` and is reported in `blocks-iam.json` (tested).

## Not yet

- Traces (on containers in general).
