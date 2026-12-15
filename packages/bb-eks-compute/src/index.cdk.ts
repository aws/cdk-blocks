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
 * Not yet: API ingress (an internal load balancer and a `TargetGroupBinding`),
 * scaling, and logs, traces and dashboard widgets. Not reachable from the
 * customer surface: only direct construction builds one.
 *
 * @internal
 */

import { createHash } from 'node:crypto';
import { KubectlV35Layer } from '@aws-cdk/lambda-layer-kubectl-v35';
import type { ScopeParent } from '@aws-cdk-blocks/core';
import { getConfigDeployment, getConfigLocation } from '@aws-cdk-blocks/core/cdk';
import {
	bootstrapLauncher,
	bundleBackendCode,
	CONTAINER_HTTP_PORT,
	ComputeBase,
	CUSTOM_IMAGE_APP_DIR,
	DEFAULT_CONTAINER_APP_DIR,
	DEFAULT_CONTAINER_IMAGE,
	DEFAULT_CONTAINER_WORKDIR,
	getBlocksRoot,
	getConfigRevision,
	getOrCreateOnRoot,
	getOrCreateVpc,
	getVpcContext,
	initializeVpc,
	registerVpcRequirements,
	sourceScopedConditions,
	uploadCodeAssets,
} from '@aws-cdk-blocks/core/cdk/internal';
import * as cdk from 'aws-cdk-lib';
import type { IWidget } from 'aws-cdk-lib/aws-cloudwatch';
import type * as ec2 from 'aws-cdk-lib/aws-ec2';
// The L1s come from aws-eks: aws-eks-v2 exports them only from aws-cdk-lib 2.268.0,
// above this package's peer floor.
import { CfnPodIdentityAssociation } from 'aws-cdk-lib/aws-eks';
import * as eks from 'aws-cdk-lib/aws-eks-v2';
import type { IRole } from 'aws-cdk-lib/aws-iam';
import {
	Effect,
	ManagedPolicy,
	PolicyStatement,
	Role,
	ServicePrincipal,
	SessionTagsPrincipal,
} from 'aws-cdk-lib/aws-iam';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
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
/** Key of the backend's Kubernetes names and the compute that has each. */
const EKS_NAMES: unique symbol = Symbol.for('BLOCKS_EKS_NAMES');
const POD_IDENTITY_TRUST: unique symbol = Symbol.for('BLOCKS_EKS_POD_IDENTITY_TRUST');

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

	constructor(scope: ScopeParent, id: string, options?: EksComputeProps) {
		super(id, { parent: scope });
		this.vcpu = options?.cpu ?? DEFAULT_CPU;
		this.workloadName = kubernetesName(this.fullId);
		claimKubernetesName(this, this.node.path, this.fullId, this.workloadName);
		validateSizing(this.node.path, this.vcpu, options?.memoryMiB, options?.replicas);

		// The cluster's nodes and pods live in a VPC. Declare the requirement
		// centrally, then reuse the backend's VPC (the app's `defaults.vpc`), or
		// derive the one shared CDK Blocks VPC — exactly as the container compute
		// does, so both computes and any in-VPC Lambda share one VPC.
		registerVpcRequirements(this as unknown as { readonly fullId: string } & typeof this, {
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
		registerVpcRequirements(this as unknown as { readonly fullId: string } & typeof this, {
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
						replicas: options?.replicas ?? 1,
						selector: { matchLabels: { 'app.kubernetes.io/name': this.workloadName } },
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
										ports: [{ containerPort: CONTAINER_HTTP_PORT }],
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
		// The pods call the endpoints as soon as they start, so they wait for the
		// endpoints and the rule admitting the cluster security group.
		registerVpcRequirements(this as unknown as { readonly fullId: string } & typeof this, {
			endpointClientDependents: [this.workload],
		});
	}

	/** Pods start only after blocks-config.json is in S3. Runs after finalizeConfigRegistry. */
	override finalize(): void {
		const configDeployment = getConfigDeployment(this);
		if (this.workload && configDeployment) this.workload.node.addDependency(configDeployment);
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
				kubectlProviderOptions: { kubectlLayer: new KubectlV35Layer(root, 'BlocksEksKubectlLayer') },
				role: Role.fromRoleArn(root, 'BlocksEksClusterRoleRef', clusterRole.roleArn, { mutable: false }),
			});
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
