// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CDK entry point for `EksCompute`: runs the backend as pods on an EKS Auto Mode
 * cluster that CDK Blocks creates in the backend's VPC.
 *
 * It mirrors the container compute (`bb-container-compute`):
 *
 * - **One cluster per backend**, created on the backend root the first time an
 *   EKS compute is constructed, in the backend's VPC (the one the app passes as
 *   `defaults.vpc`, or the one CDK Blocks derives) and its compute subnets. Auto
 *   Mode runs the nodes, the Pod Identity agent and the cluster add-ons. The
 *   Kubernetes API endpoint is private, so the kubectl provider runs in the VPC.
 * - **The same code and image.** The backend is bundled at synth, uploaded as S3
 *   assets, and a stock Node image runs the shared container bootstrap, which
 *   fetches the bundles with the compute's role (core's `cdk/container-code`).
 * - **The shared execution role**, through EKS Pod Identity: the role trusts
 *   `pods.eks.amazonaws.com`, limited to this account and region, and one Pod
 *   Identity association per compute maps the compute's service account onto it,
 *   so every Building Block's grant reaches the pods.
 * - **Self-polling jobs.** The pods run the container runtime in worker mode, so
 *   an AsyncJob or CronJob on this compute is drained by an owner-matched poller
 *   in the pods, as on a container compute.
 *
 * - **API namespaces** through an internal load balancer core builds for EKS
 *   computes, beside the container compute's, with pods registered by an Auto
 *   Mode `TargetGroupBinding` (see {@link EksCompute.apiIngress}).
 *
 * Not yet: scaling, and logs, traces and dashboard widgets. Not reachable from the
 * customer surface: only direct construction builds one.
 *
 * @internal
 */

import { createHash } from 'node:crypto';
import { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';
import type { ContainerScaling, ScopeParent } from '@aws-cdk-blocks/core';
import { getConfigDeployment, getConfigLocation } from '@aws-cdk-blocks/core/cdk';
import {
	assertSafeScaleToZero,
	bootstrapLauncher,
	bundleBackendCode,
	addApiRoute,
	CONTAINER_HTTP_PORT,
	CONTAINER_READINESS_PORT,
	CONTAINER_SERVES_API_ENV,
	type ComputeApiIngress,
	ComputeBase,
	CUSTOM_IMAGE_APP_DIR,
	DEFAULT_CONTAINER_APP_DIR,
	DEFAULT_CONTAINER_IMAGE,
	DEFAULT_CONTAINER_WORKDIR,
	getBlocksRoot,
	getOrCreateApiLoadBalancer,
	getOrCreateOnRoot,
	getOrCreateVpc,
	getVpcContext,
	initializeVpc,
	registerVpcRequirements,
	resolveScalingSignals,
	type ScalingSubject,
	sourceScopedConditions,
	uploadCodeAssets,
	validateScaling,
} from '@aws-cdk-blocks/core/cdk/internal';
import * as cdk from 'aws-cdk-lib';
import type { IWidget } from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks-v2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import { Effect, PolicyStatement, Role, ServicePrincipal, SessionTagsPrincipal } from 'aws-cdk-lib/aws-iam';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import type { EksComputeProps } from './types.js';

export type { EksComputeProps } from './types.js';

/**
 * Process-global brand marking an {@link EksCompute} instance, registered via
 * `Symbol.for` so identification survives duplicate `bb-eks-compute` copies in
 * one dependency tree, where `instanceof` fails.
 */
const EKS_COMPUTE_BRAND: unique symbol = Symbol.for('blocks:EksCompute');

/** Per-root registry keys for the backend's cluster, its namespace and the role's Pod Identity trust. */
const EKS_CLUSTER: unique symbol = Symbol.for('BLOCKS_EKS_CLUSTER');
const EKS_NAMESPACE: unique symbol = Symbol.for('BLOCKS_EKS_NAMESPACE');
const POD_IDENTITY_TRUST: unique symbol = Symbol.for('BLOCKS_EKS_POD_IDENTITY_TRUST');
const KEDA: unique symbol = Symbol.for('BLOCKS_EKS_KEDA');
const METRICS_SERVER: unique symbol = Symbol.for('BLOCKS_EKS_METRICS_SERVER');

/**
 * The KEDA Helm chart that scales EKS computes. 2.21 is tested on Kubernetes
 * 1.34–1.36 (KEDA's compatibility matrix), so it covers {@link KUBERNETES_VERSION};
 * bump the two together.
 */
const KEDA_CHART_REPOSITORY = 'https://kedacore.github.io/charts';
const KEDA_CHART_VERSION = '2.21.1';
/** Where the chart installs KEDA, and its operator's service account (the chart's default name). */
const KEDA_NAMESPACE = 'keda';
const KEDA_OPERATOR_SERVICE_ACCOUNT = 'keda-operator';

/** The Kubernetes namespace every EKS compute's workload runs in. */
const NAMESPACE = 'cdk-blocks';

/**
 * The cluster's Kubernetes version. Bumping it upgrades the control plane in
 * place (one minor version at a time), together with the kubectl layer above.
 */
const KUBERNETES_VERSION = eks.KubernetesVersion.V1_35;

/** Default pod sizing when the compute didn't set `cpu` / `memoryMiB` (the container compute's defaults). */
const DEFAULT_CPU = 0.5;
const DEFAULT_MEMORY_MIB = 1024;

/**
 * How long Kubernetes waits after SIGTERM before killing a pod: the same window
 * a container task gets, and the runtime exits as soon as its in-flight jobs finish.
 */
const TERMINATION_GRACE_SECONDS = 120;
/** How long the runtime waits for in-flight jobs on SIGTERM: a margin under the grace period. */
const DRAIN_GRACE_SECONDS = TERMINATION_GRACE_SECONDS - 10;

/**
 * How long the load balancer lets a stopping pod's in-flight requests finish
 * after it is deregistered: the API Gateway VPC link cuts every call off at its
 * 29 s integration timeout, plus a margin (the container compute's value).
 */
const API_DEREGISTRATION_DELAY = cdk.Duration.seconds(35);

/** The uid and gid the default image's unprivileged `node` user has. */
const DEFAULT_IMAGE_USER_ID = 1000;

/** Longest Kubernetes object name a DNS label allows. */
const MAX_NAME_LENGTH = 63;

/**
 * A DNS-label Kubernetes object name for a compute's `fullId`: lower case, only
 * `[a-z0-9-]`, starting and ending with a letter or digit. A name over 63
 * characters is cut and given a hash of the whole `fullId`, so two long IDs that
 * share a prefix still get different names.
 */
function kubernetesName(fullId: string): string {
	const name = fullId
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (name.length <= MAX_NAME_LENGTH) return name || 'compute';
	const hash = createHash('sha256').update(fullId).digest('hex').slice(0, 8);
	return `${name.slice(0, MAX_NAME_LENGTH - hash.length - 1).replace(/-+$/, '')}-${hash}`;
}

export class EksCompute extends ComputeBase {
	/**
	 * Brand enabling cross-copy identification via {@link EksCompute.isEksCompute}.
	 * @internal
	 */
	readonly [EKS_COMPUTE_BRAND] = true;

	/**
	 * A long-running container, like the container compute, until the customer
	 * surface gets its own `kubernetes` type: local dev then gives its namespaces
	 * the container request limit.
	 */
	override readonly type = 'container' as const;
	/** Each pod's vCPUs (from `cpu`), read by AsyncJob for per-CPU concurrency math. */
	override readonly vcpu: number;

	/** The Kubernetes name of this compute's service account and Deployment. */
	readonly workloadName: string;
	/** The backend's cluster, shared by every EKS compute in it. */
	readonly cluster?: eks.Cluster;
	/** This compute's service account and Deployment. */
	readonly workload?: eks.KubernetesManifest;

	/** The pods' environment, rendered into the Deployment at synth so {@link setEnv} works after construction. */
	private readonly environment = new Map<string, string>();
	/** The SQS queues an AsyncJob on this compute registered, for queue-depth scaling (later). */
	private readonly ownedQueues: sqs.IQueue[] = [];
	/** Number of pods (from `replicas`), or the fewest pods (`scaling.minInstances`). */
	private readonly replicas: number;
	/** The scaling config, retained so finalize can wire queue depth once queues are known. */
	private readonly scalingConfig?: ContainerScaling;
	/** Whether KEDA owns the pod count (scaling with more than one pod, or down to zero). */
	private readonly autoscaled: boolean;

	/** How scaling errors name this compute. */
	private get scalingSubject(): ScalingSubject {
		return { path: this.node.path, kind: 'EKS compute', instance: 'pod' };
	}
	/** The API ingress, provisioned on the first {@link apiIngress} call. */
	private apiIngressInfo?: ComputeApiIngress;
	/** Whether the compute serves API namespaces (set by {@link apiIngress}). */
	private servesApi = false;

	constructor(scope: ScopeParent, id: string, options?: EksComputeProps) {
		super(id, { parent: scope });
		this.vcpu = options?.cpu ?? DEFAULT_CPU;
		this.workloadName = kubernetesName(this.fullId);
		validateSizing(this.node.path, this.vcpu, options?.memoryMiB, options?.replicas);
		if (options?.replicas !== undefined && options.scaling !== undefined) {
			throw new Error(`EKS compute '${this.node.path}': set replicas or scaling, not both.`);
		}
		this.scalingConfig = options?.scaling;
		if (this.scalingConfig) validateScaling(this.scalingSubject, this.scalingConfig);
		// KEDA owns the pod count when the compute scales: the Deployment then
		// declares no replicas, so a redeploy doesn't reset the scaled count (the
		// same reason the container compute leaves DesiredCount out).
		const cfg = this.scalingConfig;
		this.autoscaled = cfg !== undefined && (cfg.maxInstances > 1 || cfg.minInstances === 0);
		this.replicas = cfg?.minInstances ?? options?.replicas ?? 1;

		// The cluster's nodes and pods live in a VPC. Declare the requirement
		// centrally, then reuse the backend's VPC (the app's `defaults.vpc`), or
		// derive the one shared CDK Blocks VPC — exactly as the container compute
		// does, so both computes and any in-VPC Lambda share one VPC.
		registerVpcRequirements(this, {
			requiresVpc: true,
			requiresEgress: true,
		});
		if (!getVpcContext(this)) {
			const root = getBlocksRoot(this);
			initializeVpc(root, { network: getOrCreateVpc(root) }, 'derived');
		}
		const vpcContext = getVpcContext(this);

		const assetPath = bundleBackendCode(this, this.fullId);
		if (!assetPath || !vpcContext) {
			// No backend module discoverable (isolated unit test without a
			// BlocksStack) — skip provisioning, as the container compute does.
			return;
		}

		const role = this.executionRole;
		this.appendPodIdentityTrustOnce(role);
		const cluster = this.getOrCreateCluster(vpcContext.vpc, vpcContext.computeSubnets);
		this.cluster = cluster;
		const namespace = this.getOrCreateNamespace(cluster);

		// Map this compute's service account onto the shared execution role. The
		// pods get the role's credentials from the Pod Identity agent, which reads
		// the association when a pod starts, so the Deployment depends on it.
		const association = new eks.CfnPodIdentityAssociation(this, 'PodIdentity', {
			clusterName: cluster.clusterName,
			namespace: NAMESPACE,
			serviceAccount: this.workloadName,
			roleArn: role.roleArn,
		});

		const codeEnvironment = uploadCodeAssets(this, assetPath, role);
		const usesDefaultImage = options?.image === undefined;
		const appDir = usesDefaultImage ? DEFAULT_CONTAINER_APP_DIR : CUSTOM_IMAGE_APP_DIR;
		const { bucketName: configBucketName, key: configKey } = getConfigLocation(this);
		const stack = cdk.Stack.of(this);
		const environment: Record<string, string> = {
			NODE_ENV: 'production',
			// ECS sets the region for a task; a pod gets none, and the bootstrap and
			// the AWS SDKs need it.
			AWS_REGION: stack.region,
			BLOCKS_STACK_NAME: this.backendStackName,
			BLOCKS_CONFIG_BUCKET: configBucketName,
			BLOCKS_CONFIG_KEY: configKey,
			BLOCKS_COMPUTE_ID: this.fullId,
			// Worker mode: the runtime starts owner-matched pollers for this compute's jobs.
			BLOCKS_SERVICE_MODE: 'worker',
			BLOCKS_APP_DIR: appDir,
			BLOCKS_DRAIN_GRACE_SECONDS: String(DRAIN_GRACE_SECONDS),
			...codeEnvironment,
		};
		for (const [key, value] of Object.entries(environment)) this.environment.set(key, value);

		const labels = { 'app.kubernetes.io/name': this.workloadName, 'app.kubernetes.io/managed-by': 'cdk-blocks' };
		const cpu = `${Math.round(this.vcpu * 1000)}m`;
		const memory = `${options?.memoryMiB ?? DEFAULT_MEMORY_MIB}Mi`;
		this.workload = new eks.KubernetesManifest(this, 'Workload', {
			cluster,
			manifest: [
				{
					apiVersion: 'v1',
					kind: 'ServiceAccount',
					metadata: { name: this.workloadName, namespace: NAMESPACE, labels },
				},
				{
					apiVersion: 'apps/v1',
					kind: 'Deployment',
					metadata: { name: this.workloadName, namespace: NAMESPACE, labels },
					spec: {
						...(this.autoscaled ? {} : { replicas: this.replicas }),
						selector: { matchLabels: { 'app.kubernetes.io/name': this.workloadName } },
						template: {
							metadata: { labels },
							spec: {
								serviceAccountName: this.workloadName,
								terminationGracePeriodSeconds: TERMINATION_GRACE_SECONDS,
								// The default image runs as its unprivileged `node` user, as on a
								// container compute; a custom image keeps its own user.
								...(usesDefaultImage
									? {
											securityContext: {
												runAsNonRoot: true,
												runAsUser: DEFAULT_IMAGE_USER_ID,
												runAsGroup: DEFAULT_IMAGE_USER_ID,
											},
										}
									: {}),
								containers: [
									{
										name: 'backend',
										image: options?.image ?? DEFAULT_CONTAINER_IMAGE,
										command: ['node', '-e', bootstrapLauncher(assetPath, appDir)],
										...(usesDefaultImage ? { workingDir: DEFAULT_CONTAINER_WORKDIR } : {}),
										// Rendered at synth, so env set after construction is included.
										env: cdk.Lazy.any({
											produce: () =>
												[...this.environment].map(([name, value]) => ({ name, value })),
										}),
										// The API (or a plain health check) and the readiness port the
										// load balancer health-checks; the runtime opens the second only
										// when the compute serves API traffic.
										ports: [
											{ name: 'http', containerPort: CONTAINER_HTTP_PORT },
											{ name: 'ready', containerPort: CONTAINER_READINESS_PORT },
										],
										resources: { requests: { cpu, memory }, limits: { cpu, memory } },
									},
								],
							},
						},
					},
				},
			],
		});
		this.workload.node.addDependency(namespace, association);
	}

	/**
	 * Serve this compute's API namespaces through an internal Application Load
	 * Balancer: the gateway calls this (once the backend is imported) for a
	 * compute that hosts an API namespace, and the load balancer resources are
	 * provisioned then — a compute that only runs jobs gets none.
	 *
	 * - One internal load balancer for every EKS compute in the backend, from
	 *   core's per-compute-kind factory (`BlocksEksApiLoadBalancer`), in the
	 *   backend's VPC beside the container compute's, with one listener for all
	 *   their API namespaces: a rule per namespace path forwards to its compute.
	 * - A target group per compute of pod IPs on the API port (8080),
	 *   health-checked on the readiness port (8081). EKS Auto Mode registers the
	 *   pods in it through a `TargetGroupBinding` on a Service for the
	 *   Deployment; the target group carries the cluster-name tag Auto Mode's
	 *   permissions require.
	 * - The load balancer reaches the pods through the cluster security group,
	 *   which Auto Mode nodes (and so their pods) use, on 8080–8081.
	 *
	 * Returns `undefined` when the compute isn't provisioned (no backend module
	 * discoverable, as in an isolated unit test).
	 *
	 * @internal
	 */
	override apiIngress(): ComputeApiIngress | undefined {
		if (!this.apiIngressInfo) {
			const vpcContext = getVpcContext(this);
			if (!this.cluster || !this.workload || !vpcContext) return undefined;
			// The load balancer forwards only to running pods, and nothing starts one
			// on a request: with none, every call gets a 503.
			if (this.replicas === 0) {
				throw new Error(
					`Compute '${this.node.path}' serves API namespaces, so it needs a running pod: set replicas or ` +
						'scaling.minInstances to 1 or more, or give the namespace its own compute.',
				);
			}
			this.servesApi = true;
			this.apiIngressInfo = this.provisionApiIngress(this.cluster, vpcContext.vpc, vpcContext.computeSubnets);
		}
		return this.apiIngressInfo;
	}

	private provisionApiIngress(cluster: eks.Cluster, vpc: ec2.IVpc, subnets: ec2.SubnetSelection): ComputeApiIngress {
		const api = getOrCreateApiLoadBalancer(this, {
			id: 'BlocksEksApiLoadBalancer',
			vpc,
			subnets,
			description: 'Blocks EKS API load balancer',
			computeKind: 'EKS',
			ruleQuotaWarningId: '@aws-cdk-blocks/bb-eks-compute:api-rule-quota',
		});
		// Tells the image entry to serve the backend's API (see containerMainEntry).
		this.environment.set(CONTAINER_SERVES_API_ENV, 'true');

		const targetGroup = new elbv2.ApplicationTargetGroup(this, 'ApiTargets', {
			vpc,
			port: CONTAINER_HTTP_PORT,
			protocol: elbv2.ApplicationProtocol.HTTP,
			targetType: elbv2.TargetType.IP,
			healthCheck: {
				port: String(CONTAINER_READINESS_PORT),
				path: '/',
				healthyHttpCodes: '200',
				interval: cdk.Duration.seconds(10),
				healthyThresholdCount: 2,
			},
			// A stopping pod is deregistered and its in-flight requests finish for this
			// long; the API Gateway VPC link cuts every call off at 29 s.
			deregistrationDelay: API_DEREGISTRATION_DELAY,
		});
		// Auto Mode's load balancing permissions (AmazonEKSLoadBalancingPolicy) only
		// cover a target group tagged with the cluster's name.
		cdk.Tags.of(targetGroup).add('eks:eks-cluster-name', cluster.clusterName);

		// The load balancer reaches the pods' IPs through the cluster security group
		// on the API and readiness ports, in one rule. Added here rather than through
		// the binding's `networking` field, which the Auto Mode docs disagree on.
		api.loadBalancer.connections.allowTo(
			new ec2.Connections({ securityGroups: [cluster.clusterSecurityGroup] }),
			ec2.Port.tcpRange(CONTAINER_HTTP_PORT, CONTAINER_READINESS_PORT),
			'AWS CDK Blocks EKS API traffic and readiness',
		);

		// A Service for the Deployment's pods, and the binding that registers their
		// IPs in the target group. The binding names the Service's port; with IP
		// targets the load balancer sends to the pod's container port directly.
		const selector = { 'app.kubernetes.io/name': this.workloadName };
		const binding = new eks.KubernetesManifest(this, 'ApiBinding', {
			cluster,
			manifest: [
				{
					apiVersion: 'v1',
					kind: 'Service',
					metadata: { name: this.workloadName, namespace: NAMESPACE },
					spec: {
						type: 'ClusterIP',
						selector,
						ports: [{ name: 'http', port: CONTAINER_HTTP_PORT, targetPort: 'http' }],
					},
				},
				{
					apiVersion: 'eks.amazonaws.com/v1',
					kind: 'TargetGroupBinding',
					metadata: { name: this.workloadName, namespace: NAMESPACE },
					spec: {
						serviceRef: { name: this.workloadName, port: CONTAINER_HTTP_PORT },
						targetGroupARN: targetGroup.targetGroupArn,
						targetType: 'ip',
					},
				},
			],
		});
		binding.node.addDependency(this.workload as eks.KubernetesManifest);

		const routePath = (path: string) => {
			// Named after the path alone on this load balancer's listener (see core's addApiRoute).
			const rule = addApiRoute(this, api, path, targetGroup);
			// Register pods only into a target group a rule forwards to.
			binding.node.addDependency(rule);
		};
		return { kind: 'load-balancer', loadBalancer: api.loadBalancer, port: api.port, vpc, subnets, routePath };
	}

	/**
	 * Pods start only after blocks-config.json is in S3 (runs after
	 * finalizeConfigRegistry), and scaling is wired once every AsyncJob has
	 * registered its queue.
	 */
	override finalize(): void {
		const configDeployment = getConfigDeployment(this);
		if (this.workload && configDeployment) this.workload.node.addDependency(configDeployment);
		if (this.cluster && this.workload && this.autoscaled) this.wireScaling(this.cluster, this.workload);
	}

	/**
	 * Scale the Deployment with a KEDA `ScaledObject` between the scaling bounds,
	 * on the signals core's shared rule picks (the container compute's defaults).
	 *
	 * - `cpu` / `memory` become KEDA's `cpu` / `memory` triggers (utilization of
	 *   the pods' requests), which need metrics-server.
	 * - `queue-depth` becomes one `aws-sqs-queue` trigger per owned queue, counting
	 *   in-flight messages too, so scale-in waits for running jobs. KEDA's operator
	 *   reads the queues with its own Pod Identity role (`identityOwner: keda`).
	 *   KEDA also wakes a compute at zero pods when a message waits, so there is no
	 *   separate wake policy.
	 *
	 * The HPA KEDA creates follows whichever trigger asks for the most pods, so a
	 * compute that serves API traffic keeps the pods its CPU needs while its queues
	 * are empty: the queue then only adds pods, as on a container compute.
	 */
	private wireScaling(cluster: eks.Cluster, workload: eks.KubernetesManifest): void {
		const cfg = this.scalingConfig as ContainerScaling;
		if (cfg.minInstances === 0) assertSafeScaleToZero(this.scalingSubject, cfg, this.ownedQueues.length);
		const { signals } = resolveScalingSignals(cfg, {
			queueCount: this.ownedQueues.length,
			servesApi: this.servesApi,
		});
		const stack = cdk.Stack.of(this);

		const triggers: Record<string, unknown>[] = [];
		let usesQueues = false;
		for (const signal of signals) {
			if (signal.on === 'cpu' || signal.on === 'memory') {
				triggers.push({
					type: signal.on,
					metricType: 'Utilization',
					metadata: { value: String(signal.targetPercent) },
				});
			} else {
				for (const queue of this.ownedQueues) {
					usesQueues = true;
					triggers.push({
						type: 'aws-sqs-queue',
						authenticationRef: { name: this.workloadName },
						metadata: {
							queueURL: queue.queueUrl,
							queueLength: String(signal.backlogPerInstance),
							awsRegion: stack.region,
							// Count in-flight messages, so scale-in waits for running jobs.
							scaleOnInFlight: 'true',
						},
					});
				}
			}
		}
		if (triggers.length === 0) return;

		const keda = this.getOrCreateKeda(cluster);
		if (triggers.some((t) => t.type === 'cpu' || t.type === 'memory')) this.getOrCreateMetricsServer(cluster);
		for (const queue of this.ownedQueues) queue.grant(keda.operatorRole, 'sqs:GetQueueAttributes');

		const scaler = new eks.KubernetesManifest(this, 'Scaling', {
			cluster,
			manifest: [
				...(usesQueues
					? [
							{
								apiVersion: 'keda.sh/v1alpha1',
								kind: 'TriggerAuthentication',
								metadata: { name: this.workloadName, namespace: NAMESPACE },
								spec: { podIdentity: { provider: 'aws', identityOwner: 'keda' } },
							},
						]
					: []),
				{
					apiVersion: 'keda.sh/v1alpha1',
					kind: 'ScaledObject',
					metadata: { name: this.workloadName, namespace: NAMESPACE },
					spec: {
						scaleTargetRef: { name: this.workloadName },
						minReplicaCount: cfg.minInstances,
						maxReplicaCount: cfg.maxInstances,
						triggers,
					},
				},
			],
		});
		// KEDA's CRDs and operator must exist, and the Deployment it scales.
		scaler.node.addDependency(keda.chart, workload);
	}

	/**
	 * KEDA in the backend's cluster, installed once: the Helm chart in the `keda`
	 * namespace, and a role its operator gets through Pod Identity to read queue
	 * attributes (each scaling compute grants it its own queues). The role trusts
	 * `pods.eks.amazonaws.com` limited to this account and region, like the shared
	 * execution role. The association exists before the chart, because the Pod
	 * Identity agent reads it when the operator's pod starts.
	 */
	private getOrCreateKeda(cluster: eks.Cluster): { chart: eks.HelmChart; operatorRole: Role } {
		return getOrCreateOnRoot(this, KEDA, (root) => {
			const operatorRole = new Role(root, 'BlocksEksKedaOperatorRole', {
				description: 'KEDA operator in the AWS CDK Blocks EKS cluster: reads SQS queue attributes for scaling',
				assumedBy: new SessionTagsPrincipal(
					new ServicePrincipal('pods.eks.amazonaws.com', {
						conditions: sourceScopedConditions(cdk.Stack.of(root), 'eks', 'cluster/*'),
					}),
				),
			});
			const association = new eks.CfnPodIdentityAssociation(root, 'BlocksEksKedaPodIdentity', {
				clusterName: cluster.clusterName,
				namespace: KEDA_NAMESPACE,
				serviceAccount: KEDA_OPERATOR_SERVICE_ACCOUNT,
				roleArn: operatorRole.roleArn,
			});
			const chart = cluster.addHelmChart('BlocksEksKeda', {
				chart: 'keda',
				repository: KEDA_CHART_REPOSITORY,
				version: KEDA_CHART_VERSION,
				release: 'keda',
				namespace: KEDA_NAMESPACE,
				createNamespace: true,
				// Wait for the operator, so ScaledObjects apply against its CRDs and webhook.
				wait: true,
			});
			chart.node.addDependency(association);
			return { chart, operatorRole };
		});
	}

	/** metrics-server, which KEDA's cpu and memory triggers read, as an EKS add-on, installed once. */
	private getOrCreateMetricsServer(cluster: eks.Cluster): eks.Addon {
		return getOrCreateOnRoot(
			this,
			METRICS_SERVER,
			(root) => new eks.Addon(root, 'BlocksEksMetricsServer', { cluster, addonName: 'metrics-server' }),
		);
	}

	/**
	 * Register an SQS queue this compute drains with its pods' poller, so its
	 * scaling can follow the queue's depth once scaling lands. Called by an
	 * AsyncJob assigned here.
	 * @internal
	 */
	override registerOwnedQueue(queue: sqs.IQueue): void {
		this.ownedQueues.push(queue);
	}

	setEnv(key: string, value: string): void {
		this.environment.set(key, value);
	}

	static isEksCompute(x: unknown): x is EksCompute {
		return (
			typeof x === 'object' && x !== null && (x as { [EKS_COMPUTE_BRAND]?: unknown })[EKS_COMPUTE_BRAND] === true
		);
	}

	protected applyTracing(): void {
		// Traces for EKS (an ADOT collector) are a later observability task. No-op
		// so enabling a Tracer doesn't fail on an EKS compute.
	}

	protected healthWidgets(_region: string): IWidget[][] {
		return [];
	}

	protected loggingWidgets(_region: string): IWidget[][] {
		return [];
	}

	protected tracingWidgets(_region: string): IWidget[][] {
		return [];
	}

	/**
	 * Let EKS Pod Identity hand out the shared execution role, once per role:
	 * `pods.eks.amazonaws.com` may assume it (and tag the session, which Pod
	 * Identity does), limited to this account and to clusters in this region.
	 * Added here, not in core, so the role trusts EKS only when an EKS compute exists.
	 */
	private appendPodIdentityTrustOnce(role: IRole): void {
		const holder = role as unknown as Record<symbol, boolean | undefined>;
		if (holder[POD_IDENTITY_TRUST]) return;
		if (!(role instanceof Role)) {
			throw new Error(
				'EksCompute requires the shared AWS CDK Blocks execution role to be a concrete iam.Role to add its Pod Identity trust',
			);
		}
		role.assumeRolePolicy?.addStatements(
			new PolicyStatement({
				effect: Effect.ALLOW,
				principals: [new ServicePrincipal('pods.eks.amazonaws.com')],
				actions: ['sts:AssumeRole', 'sts:TagSession'],
				conditions: sourceScopedConditions(cdk.Stack.of(role), 'eks', 'cluster/*'),
			}),
		);
		holder[POD_IDENTITY_TRUST] = true;
	}

	/**
	 * The backend's EKS Auto Mode cluster, created on the backend root the first
	 * time (fixed IDs, so every EKS compute shares one cluster whatever order they
	 * are constructed in). The API endpoint is private; with private subnets in
	 * the VPC, the kubectl provider runs in them to reach it.
	 */
	private getOrCreateCluster(vpc: ec2.IVpc, subnets: ec2.SubnetSelection): eks.Cluster {
		return getOrCreateOnRoot(this, EKS_CLUSTER, (root) => {
			const cluster = new eks.Cluster(root, 'BlocksEksCluster', {
				version: KUBERNETES_VERSION,
				vpc,
				vpcSubnets: [subnets],
				endpointAccess: eks.EndpointAccess.PRIVATE,
				defaultCapacityType: eks.DefaultCapacityType.AUTOMODE,
				compute: { nodePools: ['system', 'general-purpose'] },
				kubectlProviderOptions: { kubectlLayer: new KubectlV35Layer(root, 'BlocksEksKubectlLayer') },
			});
			// The cluster role the construct creates trusts eks.amazonaws.com with no
			// condition. EKS sends aws:SourceAccount and aws:SourceArn when it assumes
			// it (the EKS confused-deputy guidance), so limit it to this account and to
			// clusters in this region. The Auto Mode node role (ec2.amazonaws.com) stays
			// unconditioned: EC2 assumes it through an instance profile, which sends
			// neither key, and core's trust check accepts it as a cluster's node role.
			const clusterRole = cluster.node.tryFindChild('Role')?.node.defaultChild;
			if (!clusterRole || !cdk.CfnResource.isCfnResource(clusterRole)) {
				throw new Error(
					'EksCompute: the EKS cluster construct no longer creates its role as the child "Role".',
				);
			}
			// The construct grants sts:AssumeRole and sts:TagSession (Auto Mode tags its
			// sessions) as two statements; both get the condition.
			const conditions = sourceScopedConditions(cdk.Stack.of(root), 'eks', 'cluster/*');
			for (const statement of [0, 1]) {
				clusterRole.addPropertyOverride(
					`AssumeRolePolicyDocument.Statement.${statement}.Condition`,
					conditions,
				);
			}
			return cluster;
		});
	}

	/** The namespace every EKS compute's workload runs in, created once per cluster. */
	private getOrCreateNamespace(cluster: eks.Cluster): eks.KubernetesManifest {
		return getOrCreateOnRoot(
			this,
			EKS_NAMESPACE,
			(root) =>
				new eks.KubernetesManifest(root, 'BlocksEksNamespace', {
					cluster,
					manifest: [{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAMESPACE } }],
				}),
		);
	}
}

/** Reject pod sizes Kubernetes would refuse, so the failure names the compute at synth. */
function validateSizing(path: string, cpu: number, memoryMiB: number | undefined, replicas: number | undefined): void {
	if (!(cpu > 0) || !Number.isFinite(cpu)) {
		throw new Error(`EKS compute '${path}': cpu must be a number above 0, got: ${cpu}`);
	}
	if (memoryMiB !== undefined && (!Number.isInteger(memoryMiB) || memoryMiB < 1)) {
		throw new Error(`EKS compute '${path}': memoryMiB must be an integer of 1 or more, got: ${memoryMiB}`);
	}
	if (replicas !== undefined && (!Number.isInteger(replicas) || replicas < 0)) {
		throw new Error(`EKS compute '${path}': replicas must be an integer of 0 or more, got: ${replicas}`);
	}
}
