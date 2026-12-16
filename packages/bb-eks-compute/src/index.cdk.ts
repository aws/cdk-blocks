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
 * - **Scaling** with KEDA on CPU, memory and queue depth, from the same
 *   `scaling` option and rules as the container compute.
 *
 * - **Logs and metrics** through the Amazon CloudWatch Observability add-on, and
 *   dashboard widgets from its Container Insights metrics.
 *
 * Not yet: traces. Customers reach it through `Compute({ type: 'kubernetes' })`
 * (`@aws-cdk-blocks/bb-compute`).
 *
 * @internal
 */

import { createHash } from 'node:crypto';
import type { ContainerScaling, ScopeParent } from '@aws-cdk-blocks/core';
import { getConfigDeployment, getConfigLocation } from '@aws-cdk-blocks/core/cdk';
import {
	addApiRoute,
	assertSafeScaleToZero,
	bootstrapLauncher,
	bundleBackendCode,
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
	getConfigRevision,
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
// The L1s come from aws-eks: aws-eks-v2 exports them only from aws-cdk-lib 2.268.0,
// above this package's peer floor.
import { CfnAddon, CfnPodIdentityAssociation } from 'aws-cdk-lib/aws-eks';
import * as eks from 'aws-cdk-lib/aws-eks-v2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import {
	Effect,
	ManagedPolicy,
	PolicyStatement,
	Role,
	ServicePrincipal,
	SessionTagsPrincipal,
} from 'aws-cdk-lib/aws-iam';
import { LogGroup } from 'aws-cdk-lib/aws-logs';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import {
	applicationLogGroupName,
	buildEksApiWidgets,
	buildEksHealthWidgets,
	buildEksLoggingWidgets,
	type EksWorkloadRef,
} from './observability.js';
import type { EksComputeProps } from './types.js';
import { loadKubectlLayer } from './kubectl-layer.js';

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
/** Key of the cluster's network policy controller switch. */
const EKS_NETWORK_POLICY: unique symbol = Symbol.for('BLOCKS_EKS_NETWORK_POLICY');
/** Key of the backend's Kubernetes names and the compute that has each. */
const EKS_NAMES: unique symbol = Symbol.for('BLOCKS_EKS_NAMES');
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
/** How long the HPA waits for a steady lower count before it removes a pod. */
const SCALE_DOWN_STABILIZATION_SECONDS = 300;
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

/**
 * How long a new API pod must be ready before the old one stops: longer than the
 * target group's two 10-second health checks plus the registration of its IP.
 */
const API_MIN_READY_SECONDS = 30;

/**
 * How long a stopping API pod keeps serving after it is removed from the
 * Service, so the load balancer has deregistered it before the runtime closes.
 */
const API_PRE_STOP_SECONDS = 10;

/** Priority of the Admin-tier policy that keeps pods off an API pod's API port. */
const API_POLICY_PRIORITY = 100;

/** The uid and gid the default image's unprivileged `node` user has. */
const DEFAULT_IMAGE_USER_ID = 1000;

/** Pod-template annotation that carries the backend config's revision, so a config change replaces the pods. */
/**
 * The managed policies of the cluster role: the cluster policy, and the four
 * Auto Mode needs for nodes, storage, load balancing and networking (what the
 * `aws-eks-v2` construct attaches to a role it creates for an Auto Mode cluster).
 */
const CLUSTER_ROLE_POLICIES = [
	'AmazonEKSClusterPolicy',
	'AmazonEKSComputePolicy',
	'AmazonEKSBlockStoragePolicy',
	'AmazonEKSLoadBalancingPolicy',
	'AmazonEKSNetworkingPolicy',
];

/** The Container Insights log groups the add-on writes besides `application`. */
const CONTAINER_INSIGHTS_LOG_STREAMS = ['dataplane', 'host', 'performance'];

const CONFIG_ANNOTATION = 'cdk-blocks.aws/config-revision';

/** Longest Kubernetes object name a DNS label allows. */
const MAX_NAME_LENGTH = 63;

/**
 * A DNS-label Kubernetes object name for a compute's `fullId`: lower case, only
 * `[a-z0-9-]`, starting and ending with a letter or digit. A name over 63
 * characters is cut and given a hash of the whole `fullId`, so two long IDs that
 * share a prefix still get different names. IDs that differ only in case or in
 * the characters replaced here map to one name; {@link claimKubernetesName}
 * rejects that at synth.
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

/**
 * Record that `fullId` uses `name` in the backend's namespace, and fail synth when
 * another compute already has it: two computes would otherwise share one service
 * account, Deployment and Pod Identity association.
 */
function claimKubernetesName(scope: Construct, path: string, fullId: string, name: string): void {
	const claimed = getOrCreateOnRoot(scope, EKS_NAMES, () => new Map<string, { fullId: string; path: string }>());
	const other = claimed.get(name);
	if (other && other.fullId !== fullId) {
		throw new Error(
			`EKS compute '${path}' and '${other.path}' both get the Kubernetes name '${name}' (IDs that differ only ` +
				'in case or in characters other than letters, digits and dashes). Give one of them a different ID.',
		);
	}
	claimed.set(name, { fullId, path });
}

export class EksCompute extends ComputeBase {
	/**
	 * Brand enabling cross-copy identification via {@link EksCompute.isEksCompute}.
	 * @internal
	 */
	readonly [EKS_COMPUTE_BRAND] = true;

	/**
	 * Kubernetes pods: a long-running compute like a container, so local dev gives
	 * its namespaces the larger request limit.
	 */
	override readonly type = 'kubernetes' as const;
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
	/** Whether {@link apiIngress} provisioned API traffic, which adds the pods' readiness and rollout settings. */
	private servesApi = false;
	/** Number of pods (from `replicas`), or the fewest pods (`scaling.minInstances`). */
	private readonly replicas: number;
	/** The scaling config, retained so finalize can wire queue depth once queues are known. */
	private readonly scalingConfig?: ContainerScaling;
	/** Whether KEDA owns the pod count (scaling with more than one pod, or down to zero). */
	private readonly autoscaled: boolean;
	/** Whether {@link wireScaling} created a ScaledObject, which then owns the pod count. */
	private scaledByKeda = false;

	/** How scaling errors name this compute. */
	private get scalingSubject(): ScalingSubject {
		return { path: this.node.path, kind: 'EKS compute', instance: 'pod' };
	}
	/** The API ingress, provisioned on the first {@link apiIngress} call. */
	private apiIngressInfo?: {
		readonly ingress: ComputeApiIngress;
		readonly loadBalancer: elbv2.IApplicationLoadBalancer;
		readonly targetGroup: elbv2.ApplicationTargetGroup;
		/** The namespace paths routed here — the target group serves traffic once there is one. */
		readonly routedPaths: string[];
	};

	constructor(scope: ScopeParent, id: string, options?: EksComputeProps) {
		super(id, { parent: scope });
		this.vcpu = options?.cpu ?? DEFAULT_CPU;
		this.workloadName = kubernetesName(this.fullId);
		claimKubernetesName(this, this.node.path, this.fullId, this.workloadName);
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
		// Auto Mode nodes, and so the pods, use the cluster security group. Admit it
		// to the VPC's interface endpoints (SQS for AsyncJob, CloudWatch Logs and the
		// rest), which otherwise admit only the shared compute security group.
		registerVpcRequirements(this, {
			endpointClientSecurityGroups: [cluster.clusterSecurityGroup],
		});
		const namespace = this.getOrCreateNamespace(cluster);

		// Map this compute's service account onto the shared execution role. The
		// pods get the role's credentials from the Pod Identity agent, which reads
		// the association when a pod starts, so the Deployment depends on it.
		const association = new CfnPodIdentityAssociation(this, 'PodIdentity', {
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
						// No `replicas` here, ever: `kubectl apply` would then remove it from
						// the live object when a compute moves to KEDA, which resets the
						// Deployment to one pod. The count is patched in finalize() when KEDA
						// doesn't own it, and the patch isn't part of the applied manifest.
						selector: { matchLabels: { 'app.kubernetes.io/name': this.workloadName } },
						// A compute that serves API traffic keeps its old pods until a new pod
						// has been ready for longer than the load balancer takes to mark it
						// healthy, so a rollout never leaves the target group without a
						// healthy target. Rendered at synth, once apiIngress() has run.
						strategy: cdk.Lazy.any({
							produce: () =>
								this.servesApi
									? { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } }
									: undefined,
						}),
						minReadySeconds: cdk.Lazy.any({
							produce: () => (this.servesApi ? API_MIN_READY_SECONDS : undefined),
						}),
						template: {
							metadata: {
								labels,
								// The backend reads blocks-config.json only at startup. A
								// revision of the config (a hash, not the values) is part of the
								// pod template, so changing any value rolls out new pods instead
								// of leaving running ones on the old values.
								annotations: { [CONFIG_ANNOTATION]: getConfigRevision(this) },
							},
							spec: {
								serviceAccountName: this.workloadName,
								// The built-in general-purpose node pool runs amd64 nodes only.
								// Stated, so the image architecture a pod needs is explicit.
								nodeSelector: { 'kubernetes.io/arch': 'amd64' },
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
										// An API pod is ready once its readiness port answers, which the
										// runtime opens after the backend has loaded. On stop it waits for
										// the load balancer to deregister it before the runtime closes.
										readinessProbe: cdk.Lazy.any({
											produce: () =>
												this.servesApi
													? {
															httpGet: { path: '/', port: 'ready' },
															periodSeconds: 5,
															failureThreshold: 2,
														}
													: undefined,
										}),
										lifecycle: cdk.Lazy.any({
											produce: () =>
												this.servesApi
													? { preStop: { sleep: { seconds: API_PRE_STOP_SECONDS } } }
													: undefined,
										}),
									},
								],
							},
						},
					},
				},
			],
		});
		this.workload.node.addDependency(namespace, association);
		// The pods call the endpoints as soon as they start, so they wait for the
		// endpoints and the rule admitting the cluster security group.
		registerVpcRequirements(this, {
			endpointClientDependents: [this.workload],
		});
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
			// on a request: with none, its rules forward every call to an empty target
			// group, which answers 503.
			if (this.replicas === 0) {
				throw new Error(
					`Compute '${this.node.path}' serves API namespaces, so it needs a running pod: set replicas or ` +
						'scaling.minInstances to 1 or more, or give the namespace its own compute.',
				);
			}
			this.apiIngressInfo = this.provisionApiIngress(this.cluster, vpcContext.vpc, vpcContext.computeSubnets);
		}
		return this.apiIngressInfo.ingress;
	}

	private provisionApiIngress(
		cluster: eks.Cluster,
		vpc: ec2.IVpc,
		subnets: ec2.SubnetSelection,
	): NonNullable<EksCompute['apiIngressInfo']> {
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
		this.servesApi = true;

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

		// The runtime builds request URLs from the headers the front door stamps,
		// which holds only if every request reaches the API port through the load
		// balancer. Pods share the cluster security group, so a security group rule
		// can't keep other pods out: an Admin-tier cluster network policy denies the
		// API port to every pod, and a namespace policy admits everything else, so
		// the load balancer (not a pod) still reaches it. The pods start only after
		// both exist.
		const policies = new eks.KubernetesManifest(this, 'ApiIngressPolicy', {
			cluster,
			manifest: [
				{
					apiVersion: 'networking.k8s.aws/v1alpha1',
					kind: 'ClusterNetworkPolicy',
					metadata: { name: `${NAMESPACE}-${this.workloadName}-api` },
					spec: {
						tier: 'Admin',
						priority: API_POLICY_PRIORITY,
						subject: {
							pods: {
								namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': NAMESPACE } },
								podSelector: { matchLabels: selector },
							},
						},
						ingress: [
							{
								name: 'no-pod-to-api',
								action: 'Deny',
								from: [{ namespaces: {} }],
								ports: [{ portNumber: { protocol: 'TCP', port: CONTAINER_HTTP_PORT } }],
							},
						],
					},
				},
				{
					apiVersion: 'networking.k8s.io/v1',
					kind: 'NetworkPolicy',
					metadata: { name: `${this.workloadName}-ingress`, namespace: NAMESPACE },
					spec: {
						podSelector: { matchLabels: selector },
						policyTypes: ['Ingress'],
						ingress: [{ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }] }],
					},
				},
			],
		});
		// The namespaced NetworkPolicy needs its namespace, and both need the
		// controller switch.
		policies.node.addDependency(
			this.getOrCreateNamespace(cluster),
			this.getOrCreateNetworkPolicyController(cluster),
		);
		(this.workload as eks.KubernetesManifest).node.addDependency(policies);

		const routedPaths: string[] = [];
		const routePath = (path: string) => {
			// Named after the path alone on this load balancer's listener (see core's addApiRoute).
			const rule = addApiRoute(this, api, path, targetGroup);
			// Register pods only into a target group a rule forwards to.
			binding.node.addDependency(rule);
			routedPaths.push(path);
		};
		return {
			ingress: { kind: 'load-balancer', loadBalancer: api.loadBalancer, port: api.port, vpc, subnets, routePath },
			loadBalancer: api.loadBalancer,
			targetGroup,
			routedPaths,
		};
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
		if (this.cluster && this.workload && !this.scaledByKeda) this.patchReplicas(this.cluster, this.workload);
	}

	/**
	 * Set the pod count when no ScaledObject owns it: the fixed `replicas`, or
	 * the scaling minimum when the strategy has no trigger to follow. A patch, not
	 * part of the applied manifest, so moving the compute to KEDA later removes
	 * only this resource (its restore patch is empty) and the running count
	 * carries over to the HPA. Applied after the Deployment, which starts with
	 * one pod.
	 */
	private patchReplicas(cluster: eks.Cluster, workload: eks.KubernetesManifest): void {
		const replicas = new eks.KubernetesPatch(this, 'Replicas', {
			cluster,
			resourceName: `deployment/${this.workloadName}`,
			resourceNamespace: NAMESPACE,
			applyPatch: { spec: { replicas: this.replicas } },
			restorePatch: {},
		});
		replicas.node.addDependency(workload);
	}

	/**
	 * Scale the Deployment with a KEDA `ScaledObject` between the scaling bounds,
	 * on the signals core's shared rule picks (the container compute's defaults).
	 *
	 * - `cpu` / `memory` become KEDA's `cpu` / `memory` triggers (utilization of
	 *   the pods' requests), which need metrics-server.
	 * - `queue-depth` becomes one `aws-sqs-queue` trigger per owned queue, counting
	 *   in-flight messages too, so running jobs keep pods. Scale-in removes at most
	 *   one pod a minute; a removed pod stops polling and finishes its jobs within
	 *   the drain grace period, as a stopping ECS task does. KEDA's operator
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
		// The queues a queue-depth trigger reads: only those get KEDA's read grant.
		const triggerQueues: sqs.IQueue[] = [];
		for (const signal of signals) {
			if (signal.on === 'cpu' || signal.on === 'memory') {
				triggers.push({
					type: signal.on,
					metricType: 'Utilization',
					metadata: { value: String(signal.targetPercent) },
				});
			} else {
				for (const queue of this.ownedQueues) {
					triggerQueues.push(queue);
					triggers.push({
						type: 'aws-sqs-queue',
						authenticationRef: { name: this.workloadName },
						metadata: {
							queueURL: queue.queueUrl,
							queueLength: String(signal.backlogPerInstance),
							awsRegion: stack.region,
							// Count in-flight messages too, so running jobs keep pods. KEDA divides
							// by `queueLength`, so this slows scale-in rather than stopping it: a
							// removed pod drains its jobs for the grace period, as on ECS.
							scaleOnInFlight: 'true',
						},
					});
				}
			}
		}
		// No trigger (an empty strategy, or queue depth on a compute with no
		// queues): nothing would change the count, so the Deployment keeps the
		// minimum itself (see patchReplicas). At a minimum of 0 nothing would ever
		// start a pod.
		if (triggers.length === 0) {
			if (cfg.minInstances === 0) {
				throw new Error(
					`EKS compute '${this.node.path}': scaling.minInstances is 0, but its scaling strategy gives KEDA no ` +
						'trigger, so nothing would ever start a pod. Omit strategy, or use queue-depth with an AsyncJob or CronJob on it.',
				);
			}
			return;
		}
		this.scaledByKeda = true;

		const keda = this.getOrCreateKeda(cluster);
		if (triggers.some((t) => t.type === 'cpu' || t.type === 'memory')) this.getOrCreateMetricsServer(cluster);
		for (const queue of triggerQueues) queue.grant(keda.operatorRole, 'sqs:GetQueueAttributes');

		const scaler = new eks.KubernetesManifest(this, 'Scaling', {
			cluster,
			manifest: [
				...(triggerQueues.length > 0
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
						advanced: {
							horizontalPodAutoscalerConfig: {
								// KEDA names its HPA `keda-hpa-<name>` by default, which can pass the
								// 63-character limit; the workload name is already within it.
								name: this.workloadName,
								// Remove at most one pod a minute, after five steady minutes, so a
								// burst of jobs isn't cut off at once when the queue empties.
								behavior: {
									scaleDown: {
										stabilizationWindowSeconds: SCALE_DOWN_STABILIZATION_SECONDS,
										policies: [{ type: 'Pods', value: 1, periodSeconds: 60 }],
									},
								},
							},
						},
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
		// Container tracing is a no-op on the container compute too (its ADOT
		// story is open, see its DESIGN); EKS follows it, so enabling a Tracer
		// doesn't fail on an EKS compute. The Tracer's runtime still logs.
	}

	protected healthWidgets(region: string): IWidget[][] {
		const ref = this.workloadRef();
		if (!ref) return [];
		const health = buildEksHealthWidgets(ref, region);
		// API widgets once a namespace path is routed here (a target group's metrics
		// need it attached to the load balancer, which its first rule does).
		const api = this.apiIngressInfo;
		return api && api.routedPaths.length > 0
			? [...health, ...buildEksApiWidgets(api.loadBalancer, api.targetGroup, region)]
			: health;
	}

	protected loggingWidgets(region: string): IWidget[][] {
		const ref = this.workloadRef();
		return ref ? buildEksLoggingWidgets(ref, region) : [];
	}

	protected tracingWidgets(_region: string): IWidget[][] {
		return [];
	}

	/** Where this compute's pods report metrics and logs, once it is provisioned. */
	private workloadRef(): EksWorkloadRef | undefined {
		if (!this.cluster) return undefined;
		return { clusterName: this.cluster.clusterName, namespace: NAMESPACE, workloadName: this.workloadName };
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
			// The cluster role, made here rather than by the construct, so its whole
			// trust policy is ours: eks.amazonaws.com may assume it and tag the session
			// (Auto Mode tags its sessions), limited by aws:SourceAccount and
			// aws:SourceArn to clusters in this account and region (the EKS
			// confused-deputy guidance). The construct is handed an immutable
			// reference, so it adds neither its own unconditioned trust statement nor
			// managed policies; the policies it would attach (the cluster policy and
			// Auto Mode's four) are attached here. The Auto Mode node role
			// (ec2.amazonaws.com) stays the construct's and unconditioned: EC2 assumes
			// it through an instance profile, which sends neither key, and core's
			// trust check accepts it as a cluster's node role.
			const clusterRole = new Role(root, 'BlocksEksClusterRole', {
				assumedBy: new SessionTagsPrincipal(
					new ServicePrincipal('eks.amazonaws.com', {
						conditions: sourceScopedConditions(cdk.Stack.of(root), 'eks', 'cluster/*'),
					}),
				),
				managedPolicies: CLUSTER_ROLE_POLICIES.map((name) => ManagedPolicy.fromAwsManagedPolicyName(name)),
			});
			const cluster = new eks.Cluster(root, 'BlocksEksCluster', {
				version: KUBERNETES_VERSION,
				vpc,
				vpcSubnets: [subnets],
				endpointAccess: eks.EndpointAccess.PRIVATE,
				defaultCapacityType: eks.DefaultCapacityType.AUTOMODE,
				compute: { nodePools: ['system', 'general-purpose'] },
				kubectlProviderOptions: { kubectlLayer: new (loadKubectlLayer())(root, 'BlocksEksKubectlLayer') },
				role: Role.fromRoleArn(root, 'BlocksEksClusterRoleRef', clusterRole.roleArn, { mutable: false }),
			});
			this.addObservability(root, cluster);
			return cluster;
		});
	}

	/**
	 * Turn on network policy enforcement in the Auto Mode cluster, once per
	 * cluster: Auto Mode enforces policies only after this ConfigMap is applied.
	 */
	private getOrCreateNetworkPolicyController(cluster: eks.Cluster): eks.KubernetesManifest {
		return getOrCreateOnRoot(
			this,
			EKS_NETWORK_POLICY,
			(root) =>
				new eks.KubernetesManifest(root, 'BlocksEksNetworkPolicy', {
					cluster,
					// Apply over a ConfigMap of that name that may already exist.
					overwrite: true,
					manifest: [
						{
							apiVersion: 'v1',
							kind: 'ConfigMap',
							metadata: { name: 'amazon-vpc-cni', namespace: 'kube-system' },
							data: { 'enable-network-policy-controller': 'true' },
						},
					],
				}),
		);
	}

	/**
	 * Container logs and pod metrics for the cluster, set up with it: the Amazon
	 * CloudWatch Observability add-on, whose Fluent Bit ships every container's
	 * output to `/aws/containerinsights/<cluster>/application` and whose agent
	 * publishes Container Insights metrics. Its log groups (`application`, and
	 * the `dataplane`, `host` and `performance` ones the add-on also writes) are
	 * created here first, with the stack's `defaults.logRetention` and removed
	 * with the stack, so the add-on writes to them rather than creating ones that
	 * never expire and outlive the cluster. The agent's role (CloudWatch Agent
	 * permissions) is reached through Pod Identity on `amazon-cloudwatch/cloudwatch-agent`,
	 * and trusts `pods.eks.amazonaws.com` limited to this account and region.
	 * Application Signals, OTLP and the Prometheus monitor are turned off: the
	 * runtime sends no traces there.
	 */
	private addObservability(root: Construct, cluster: eks.Cluster): void {
		const logGroups = [
			new LogGroup(root, 'BlocksEksApplicationLogs', {
				logGroupName: applicationLogGroupName(cluster.clusterName),
				retention: this.defaults.logRetention,
				removalPolicy: cdk.RemovalPolicy.DESTROY,
			}),
			...CONTAINER_INSIGHTS_LOG_STREAMS.map(
				(name) =>
					new LogGroup(root, `BlocksEks${name[0].toUpperCase()}${name.slice(1)}Logs`, {
						logGroupName: `/aws/containerinsights/${cluster.clusterName}/${name}`,
						retention: this.defaults.logRetention,
						removalPolicy: cdk.RemovalPolicy.DESTROY,
					}),
			),
		];
		const agentRole = new Role(root, 'BlocksEksCloudWatchAgentRole', {
			description:
				'CloudWatch agent and Fluent Bit in the AWS CDK Blocks EKS cluster: container logs and metrics',
			assumedBy: new SessionTagsPrincipal(
				new ServicePrincipal('pods.eks.amazonaws.com', {
					conditions: sourceScopedConditions(cdk.Stack.of(root), 'eks', 'cluster/*'),
				}),
			),
			managedPolicies: [ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy')],
		});
		const addon = new CfnAddon(root, 'BlocksEksCloudWatchObservability', {
			clusterName: cluster.clusterName,
			addonName: 'amazon-cloudwatch-observability',
			podIdentityAssociations: [{ serviceAccount: 'cloudwatch-agent', roleArn: agentRole.roleArn }],
			configurationValues: JSON.stringify({
				applicationSignals: { enabled: false },
				otlp: { enabled: false },
				otelPrometheusMonitor: { enabled: false },
			}),
		});
		addon.node.addDependency(...logGroups);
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
	// Kubernetes counts CPU in millicores, so less than one rounds to nothing.
	// `Compute` users set these as `size.vcpu` and `size.memory`.
	if (!(cpu >= 0.001) || !Number.isFinite(cpu)) {
		throw new Error(`EKS compute '${path}': cpu (size.vcpu) must be a number of 0.001 or more, got: ${cpu}`);
	}
	if (memoryMiB !== undefined && (!Number.isInteger(memoryMiB) || memoryMiB < 1)) {
		throw new Error(`EKS compute '${path}': memoryMiB (size.memory) must be an integer of 1 or more, got: ${memoryMiB}`);
	}
	if (replicas !== undefined && (!Number.isInteger(replicas) || replicas < 0)) {
		throw new Error(`EKS compute '${path}': replicas must be an integer of 0 or more, got: ${replicas}`);
	}
}
