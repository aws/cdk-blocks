# @aws-cdk-blocks/bb-eks-compute

The package behind `new Compute(scope, id, { type: 'kubernetes' })`. It is published as a dependency of `@aws-cdk-blocks/bb-compute`, but you don't construct `EksCompute` yourself: use `Compute` (see the [bb-compute README](../bb-compute/README.md)).

An app with a `kubernetes` compute must install the optional peer dependency `@aws-cdk/lambda-layer-kubectl-v35`, which holds the kubectl tool CDK deploys the manifests with. Without it, synth throws an error that names the install command:

```bash
npm install --save-dev @aws-cdk/lambda-layer-kubectl-v35
```

`EksCompute` runs the backend as pods on an EKS Auto Mode cluster that AWS CDK Blocks creates in the backend's VPC:

- One cluster per backend, in the same VPC as the container compute and any in-VPC Lambda (the app's `defaults.vpc`, or the one AWS CDK Blocks derives). Auto Mode runs the nodes. The Kubernetes API endpoint is private.
- The same code and image as the container compute: the backend is bundled at synth, uploaded as S3 assets, and a stock Node image runs the shared container bootstrap (from core) to fetch and start it.
- The shared execution role through EKS Pod Identity, so every Building Block's grants reach the pods.
- AsyncJob and CronJob work on it as on a container compute: the pods drain the jobs' queues.
- API namespaces on it are served through an internal load balancer AWS CDK Blocks creates for EKS computes, beside the container compute's, with the pods registered by an EKS Auto Mode `TargetGroupBinding`.

- `scaling` takes the same bounds and strategy as a container compute. AWS CDK Blocks installs KEDA in the cluster to apply them, and metrics-server when CPU or memory drives scaling.

- Container logs and pod metrics go to CloudWatch through the CloudWatch Observability add-on, and the compute's dashboard section shows its pods, API and recent errors.

Not yet: traces. See [DESIGN.md](./DESIGN.md).
