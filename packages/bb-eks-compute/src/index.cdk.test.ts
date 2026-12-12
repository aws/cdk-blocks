// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CDK tests for `EksCompute`: one Auto Mode cluster per backend in the backend's
 * VPC, the shared execution role through EKS Pod Identity, the workload
 * manifest, and AsyncJob delivery to its pods' poller.
 */

import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
// The CDK entry, as the test runs with --conditions=cdk (types resolve to the mock).
import { AsyncJob } from '@aws-cdk-blocks/bb-async-job';
import { LambdaCompute } from '@aws-cdk-blocks/bb-lambda-compute/cdk';
import { BlocksPresets, BlocksStack, Scope } from '@aws-cdk-blocks/core/cdk';
import {
	assertEveryRoleBoundedAndReported,
	finalizeVpc,
	GUARD_BOUNDARY,
	getOrCreateVpc,
} from '@aws-cdk-blocks/core/cdk/internal';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { EksCompute } from './index.cdk.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let tmpDir: string;
let handlerPath: string;
let backendPath: string;

before(() => {
	// Satisfies assertCdkConditionActive(), which BlocksStack.create() calls.
	process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --conditions=cdk`;
	// Inside the repo: the Lambda bundler only takes entry files under the project root.
	tmpDir = mkdtempSync(join(__dirname, 'tmp-eks-'));
	handlerPath = join(tmpDir, 'handler.mjs');
	writeFileSync(handlerPath, "export const handler = async () => ({ statusCode: 200, body: '{}' });\n");
	// A no-op backend so the co-bundle has something to import.
	backendPath = join(tmpDir, 'backend.mjs');
	writeFileSync(backendPath, 'export default () => {};\n');
});

after(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

async function makeStack(id: string) {
	const app = new cdk.App();
	return BlocksStack.create(app, id, {
		backendHandlerPath: handlerPath,
		backendCDKPath: backendPath,
		defaults: BlocksPresets.production,
		defaultComputeFactory: (root: unknown) => new LambdaCompute(root as never, 'DefaultCompute'),
	} as never);
}

type Resource = { Type: string; Properties: Record<string, any>; DependsOn?: string[] };

/** The Kubernetes objects each manifest resource applies, keyed by kind. */
function manifestObjects(template: Template): Record<string, any>[] {
	const manifests = Object.values(template.findResources('Custom::AWSCDK-EKS-KubernetesResource')) as Resource[];
	return manifests.flatMap((m) => JSON.parse(stringify(m.Properties.Manifest)));
}

/** The pod-count patches: what each sets, and what its removal applies. */
function replicasPatches(template: Template): { resource: string; apply: unknown; restore: unknown }[] {
	return Object.values(template.findResources('Custom::AWSCDK-EKS-KubernetesPatch') as Record<string, Resource>).map(
		(p) => ({
			resource: p.Properties.ResourceName,
			apply: JSON.parse(p.Properties.ApplyPatchJson),
			restore: JSON.parse(p.Properties.RestorePatchJson),
		}),
	);
}

/** How many EKS add-ons named `name` the template installs. */
function addonCount(template: Template, name: string): number {
	return Object.keys(template.findResources('AWS::EKS::Addon', { Properties: { AddonName: name } })).length;
}

/** A manifest's JSON with its CloudFormation joins flattened to placeholders, so it parses. */
function stringify(value: unknown): string {
	if (typeof value === 'string') return value;
	const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
	if (join) return join[1].map((part) => (typeof part === 'string' ? part : 'TOKEN')).join(join[0]);
	throw new Error(`unexpected manifest value: ${JSON.stringify(value)}`);
}

describe('EksCompute — Auto Mode cluster in the backend VPC', () => {
	test('provisions one private Auto Mode cluster, shared by every EKS compute', async () => {
		const stack = await makeStack('EksStack');
		const first = new EksCompute(stack as never, 'worker', { cpu: 1, memoryMiB: 2048 });
		const second = new EksCompute(stack as never, 'reports');
		assert.ok(EksCompute.isEksCompute(first));
		assert.strictEqual(first.type, 'kubernetes');
		assert.strictEqual(first.vcpu, 1);
		assert.strictEqual(first.cluster, second.cluster);

		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.resourceCountIs('AWS::EC2::VPC', 1);
		template.resourceCountIs('AWS::EKS::Cluster', 1);
		template.hasResourceProperties('AWS::EKS::Cluster', {
			ComputeConfig: Match.objectLike({ Enabled: true, NodePools: ['system', 'general-purpose'] }),
			ResourcesVpcConfig: Match.objectLike({ EndpointPrivateAccess: true, EndpointPublicAccess: false }),
		});
		// One namespace for the cluster, one service account + Deployment per compute.
		const kinds = manifestObjects(template).map((o) => `${o.kind}/${o.metadata.name}`);
		assert.deepStrictEqual(kinds.sort(), [
			'Deployment/eksstack-reports',
			'Deployment/eksstack-worker',
			'Namespace/cdk-blocks',
			'ServiceAccount/eksstack-reports',
			'ServiceAccount/eksstack-worker',
		]);
	});

	test('maps each service account onto the shared execution role with Pod Identity', async () => {
		const stack = await makeStack('EksPodIdentity');
		const compute = new EksCompute(stack as never, 'worker');
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.hasResourceProperties('AWS::EKS::PodIdentityAssociation', {
			Namespace: 'cdk-blocks',
			ServiceAccount: compute.workloadName,
			RoleArn: stack.resolve(stack.executionRole.roleArn),
		});
		// The shared role trusts pods.eks, scoped to this account and region.
		template.hasResourceProperties('AWS::IAM::Role', {
			AssumeRolePolicyDocument: {
				Statement: Match.arrayWith([
					Match.objectLike({
						Principal: { Service: 'pods.eks.amazonaws.com' },
						Action: ['sts:AssumeRole', 'sts:TagSession'],
						Condition: Match.objectLike({
							StringEquals: { 'aws:SourceAccount': Match.anyValue() },
							ArnLike: { 'aws:SourceArn': Match.anyValue() },
						}),
					}),
				]),
			},
		});
	});

	for (const minimizePolicies of [false, true]) {
		test(`scopes the whole cluster role trust to this account and region (minimizePolicies: ${minimizePolicies})`, async () => {
			const app = new cdk.App({ context: { '@aws-cdk/aws-iam:minimizePolicies': minimizePolicies } });
			const stack = (await BlocksStack.create(app, `EksClusterRole${minimizePolicies}`, {
				backendHandlerPath: handlerPath,
				backendCDKPath: backendPath,
				defaults: BlocksPresets.production,
				defaultComputeFactory: (root: unknown) => new LambdaCompute(root as never, 'DefaultCompute'),
			} as never)) as unknown as cdk.Stack;
			new EksCompute(stack as never, 'worker');
			const template = Template.fromStack(stack);
			const roles = template.findResources('AWS::IAM::Role') as Record<string, Resource>;
			// Every trust statement is complete: no statement made of a condition alone.
			for (const role of Object.values(roles)) {
				for (const statement of role.Properties.AssumeRolePolicyDocument.Statement as Record<string, any>[]) {
					assert.strictEqual(statement.Effect, 'Allow');
					assert.ok(statement.Principal && statement.Action, JSON.stringify(statement));
				}
			}
			// The cluster runs as the role whose eks.amazonaws.com trust carries both conditions.
			const [cluster] = Object.values(template.findResources('AWS::EKS::Cluster')) as Resource[];
			const [roleId] = cluster.Properties.RoleArn['Fn::GetAtt'];
			const statements = (
				roles[roleId].Properties.AssumeRolePolicyDocument.Statement as Record<string, any>[]
			).filter((s) => s.Principal?.Service === 'eks.amazonaws.com');
			assert.deepStrictEqual(statements.flatMap((s) => [s.Action].flat()).sort(), [
				'sts:AssumeRole',
				'sts:TagSession',
			]);
			for (const statement of statements) {
				assert.ok(statement.Condition?.StringEquals?.['aws:SourceAccount'], 'has aws:SourceAccount');
				assert.ok(statement.Condition?.ArnLike?.['aws:SourceArn'], 'has aws:SourceArn');
			}
			assert.strictEqual(roles[roleId].Properties.ManagedPolicyArns.length, 5);
		});
	}

	test('adds the Pod Identity trust once, however many EKS computes there are', async () => {
		const stack = await makeStack('EksTrustOnce');
		new EksCompute(stack as never, 'a');
		new EksCompute(stack as never, 'b');
		// Only the shared execution role: the cluster's own add-on roles trust pods.eks too.
		const roles = Template.fromStack(stack as unknown as cdk.Stack).findResources('AWS::IAM::Role') as Record<
			string,
			Resource
		>;
		const executionRoleId = stack.resolve((stack.executionRole.node.defaultChild as cdk.CfnElement).logicalId);
		const statements = roles[executionRoleId].Properties.AssumeRolePolicyDocument.Statement as {
			Principal?: { Service?: unknown };
		}[];
		assert.strictEqual(statements.filter((s) => s.Principal?.Service === 'pods.eks.amazonaws.com').length, 1);
	});

	test('runs the container bootstrap in worker mode, with env set after construction', async () => {
		const stack = await makeStack('EksWorkload');
		const compute = new EksCompute(stack as never, 'worker', { cpu: 0.25, memoryMiB: 512, replicas: 2 });
		compute.setEnv('LATE_SETTING', 'on');
		const deployment = manifestObjects(Template.fromStack(stack as unknown as cdk.Stack)).find(
			(o) => o.kind === 'Deployment',
		);
		assert.ok(deployment);
		// The count is patched, never applied (see the scaling tests).
		assert.ok(!('replicas' in deployment.spec));
		const pod = deployment.spec.template.spec;
		assert.strictEqual(pod.serviceAccountName, compute.workloadName);
		assert.deepStrictEqual(pod.securityContext, { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000 });
		const [container] = pod.containers;
		assert.deepStrictEqual(container.command.slice(0, 2), ['node', '-e']);
		assert.deepStrictEqual(container.resources.requests, { cpu: '250m', memory: '512Mi' });
		const env = Object.fromEntries(container.env.map((e: { name: string; value: string }) => [e.name, e.value]));
		assert.strictEqual(env.BLOCKS_SERVICE_MODE, 'worker');
		assert.strictEqual(env.BLOCKS_COMPUTE_ID, compute.fullId);
		assert.strictEqual(env.LATE_SETTING, 'on');
		for (const key of ['AWS_REGION', 'BLOCKS_CODE_BUCKET', 'BLOCKS_CODE_MAIN_KEY', 'BLOCKS_CONFIG_BUCKET']) {
			assert.ok(key in env, `the pod env has ${key}`);
		}
	});

	test('the Deployment waits for its Pod Identity association and the namespace', async () => {
		const stack = await makeStack('EksOrdering');
		new EksCompute(stack as never, 'worker');
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		const manifests = template.findResources('Custom::AWSCDK-EKS-KubernetesResource') as Record<string, Resource>;
		const [associationId] = Object.keys(template.findResources('AWS::EKS::PodIdentityAssociation'));
		const workload = Object.entries(manifests).find(([, m]) =>
			stringify(m.Properties.Manifest).includes('"Deployment"'),
		);
		const namespace = Object.entries(manifests).find(([, m]) =>
			stringify(m.Properties.Manifest).includes('"Namespace"'),
		);
		assert.ok(workload && namespace && associationId);
		assert.ok(workload[1].DependsOn?.includes(associationId), 'depends on the Pod Identity association');
		assert.ok(workload[1].DependsOn?.includes(namespace[0]), 'depends on the namespace');
	});

	test('an AsyncJob on it is drained by the pods, with no Lambda event source', async () => {
		const stack = await makeStack('EksJobs');
		const compute = new EksCompute(stack as never, 'worker');
		const scoped = new Scope('jobs', { parent: stack as never });
		scoped._compute = compute;
		new AsyncJob(scoped as never, 'reports', { handler: async () => {}, trackStatus: false });
		Template.fromStack(stack as unknown as cdk.Stack).resourceCountIs('AWS::Lambda::EventSourceMapping', 0);
	});

	test('names a long ID within 63 characters and keeps it unique', async () => {
		const stack = await makeStack('EksNames');
		const long = 'x'.repeat(70);
		const a = new EksCompute(stack as never, `${long}-a`);
		const b = new EksCompute(stack as never, `${long}-b`);
		assert.ok(a.workloadName.length <= 63 && b.workloadName.length <= 63);
		assert.notStrictEqual(a.workloadName, b.workloadName);
		assert.match(a.workloadName, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
	});

	test('rejects two computes whose IDs map to one Kubernetes name', async () => {
		const stack = await makeStack('EksNameClash');
		new EksCompute(stack as never, 'Worker');
		assert.throws(
			() => new EksCompute(stack as never, 'worker'),
			/both get the Kubernetes name 'eksnameclash-worker'/,
		);
	});

	test('admits the pods to the VPC endpoints and waits for them', async () => {
		const stack = await makeStack('EksEndpoints');
		const compute = new EksCompute(stack as never, 'worker');
		const scoped = new Scope('jobs', { parent: stack as never });
		scoped._compute = compute;
		new AsyncJob(scoped as never, 'reports', { handler: async () => {}, trackStatus: false });
		// BlocksStack.create() finalizes the VPC after the backend module runs; these
		// blocks are built after it, so finalize here as it would.
		finalizeVpc(stack as never, { network: getOrCreateVpc(stack as never) });
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		const [clusterId] = Object.keys(template.findResources('AWS::EKS::Cluster'));
		const clusterGroup = { 'Fn::GetAtt': [clusterId, 'ClusterSecurityGroupId'] };
		const rules = [
			...Object.values(template.findResources('AWS::EC2::SecurityGroupIngress')).map((r) => r.Properties),
			...Object.values(template.findResources('AWS::EC2::SecurityGroup')).flatMap(
				(r) => r.Properties.SecurityGroupIngress ?? [],
			),
		];
		assert.ok(
			rules.some(
				(r) => r.FromPort === 443 && JSON.stringify(r.SourceSecurityGroupId) === JSON.stringify(clusterGroup),
			),
			'an endpoint security group admits the cluster security group on 443',
		);
		const manifests = template.findResources('Custom::AWSCDK-EKS-KubernetesResource') as Record<string, Resource>;
		const workload = Object.values(manifests).find((m) =>
			stringify(m.Properties.Manifest).includes('"Deployment"'),
		);
		const endpoints = Object.keys(template.findResources('AWS::EC2::VPCEndpoint'));
		assert.ok(endpoints.length > 0);
		assert.ok(
			endpoints.some((id) => workload?.DependsOn?.includes(id)),
			'the Deployment waits for the endpoints',
		);
	});

	test('puts a config revision in the pod template and runs on amd64 nodes', async () => {
		const stack = await makeStack('EksConfigRevision');
		new EksCompute(stack as never, 'worker');
		const deployment = manifestObjects(Template.fromStack(stack as unknown as cdk.Stack)).find(
			(o) => o.kind === 'Deployment',
		);
		assert.ok(deployment);
		const { metadata, spec } = deployment.spec.template;
		// A changed config value changes the pod template, which rolls out new pods.
		// A revision, not the config values, which stay in the private S3 object.
		assert.match(metadata.annotations['cdk-blocks.aws/config-revision'], /^[0-9a-f]{16}$/);
		assert.ok(!('cdk-blocks.aws/config' in metadata.annotations));
		assert.deepStrictEqual(spec.nodeSelector, { 'kubernetes.io/arch': 'amd64' });
	});

	test('provisions no load balancer for a compute that serves no API', async () => {
		const stack = await makeStack('EksNoApi');
		new EksCompute(stack as never, 'worker');
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
		template.resourceCountIs('AWS::ElasticLoadBalancingV2::TargetGroup', 0);
	});

	test('serves API namespaces through its own internal load balancer and a TargetGroupBinding', async () => {
		const stack = await makeStack('EksApi');
		const compute = new EksCompute(stack as never, 'api');
		const ingress = compute.apiIngress();
		assert.ok(ingress?.kind === 'load-balancer');
		assert.strictEqual(compute.apiIngress(), ingress, 'the same ingress on every call');
		assert.strictEqual(ingress.port, 10_000);
		assert.strictEqual(ingress.loadBalancer.node.id, 'BlocksEksApiLoadBalancer');
		ingress.routePath('/cdk-blocks/api/orders');

		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
		template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal' });
		template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
			TargetType: 'ip',
			Port: 8080,
			HealthCheckPort: '8081',
			Tags: Match.arrayWith([Match.objectLike({ Key: 'eks:eks-cluster-name' })]),
		});
		template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
			Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/cdk-blocks/api/orders'] } }],
		});
		// The load balancer reaches the pods through the cluster security group on 8080-8081.
		template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
			FromPort: 8080,
			ToPort: 8081,
			GroupId: Match.objectLike({ 'Fn::GetAtt': Match.arrayWith(['ClusterSecurityGroupId']) }),
		});

		const objects = manifestObjects(template);
		const binding = objects.find((o) => o.kind === 'TargetGroupBinding');
		assert.ok(binding, 'a TargetGroupBinding is applied');
		assert.strictEqual(binding.apiVersion, 'eks.amazonaws.com/v1');
		assert.deepStrictEqual(binding.spec.serviceRef, { name: compute.workloadName, port: 8080 });
		assert.strictEqual(binding.spec.targetType, 'ip');
		const service = objects.find((o) => o.kind === 'Service');
		assert.deepStrictEqual(service?.spec.selector, { 'app.kubernetes.io/name': compute.workloadName });

		const pod = objects.find((o) => o.kind === 'Deployment')?.spec.template.spec;
		const env = Object.fromEntries(
			pod.containers[0].env.map((e: { name: string; value: string }) => [e.name, e.value]),
		);
		assert.strictEqual(env.BLOCKS_CONTAINER_SERVES_API, 'true', 'the image entry serves the API');
	});

	test('an API rollout keeps the old pod until the new one has been ready long enough', async () => {
		const stack = await makeStack('EksApiRollout');
		const api = new EksCompute(stack as never, 'api');
		api.apiIngress();
		new EksCompute(stack as never, 'worker');
		const deployments = manifestObjects(Template.fromStack(stack as unknown as cdk.Stack)).filter(
			(o) => o.kind === 'Deployment',
		);
		const apiDeployment = deployments.find((d) => d.metadata.name === api.workloadName);
		assert.ok(apiDeployment);
		assert.deepStrictEqual(apiDeployment.spec.strategy, {
			type: 'RollingUpdate',
			rollingUpdate: { maxUnavailable: 0, maxSurge: 1 },
		});
		assert.strictEqual(apiDeployment.spec.minReadySeconds, 30);
		const [container] = apiDeployment.spec.template.spec.containers;
		assert.deepStrictEqual(container.readinessProbe.httpGet, { path: '/', port: 'ready' });
		assert.deepStrictEqual(container.lifecycle, { preStop: { sleep: { seconds: 10 } } });
		// A compute that only runs jobs has no readiness port, so it gets none of these.
		const worker = deployments.find((d) => d.metadata.name !== api.workloadName);
		assert.ok(worker);
		assert.strictEqual(worker.spec.strategy, undefined);
		assert.strictEqual(worker.spec.template.spec.containers[0].readinessProbe, undefined);
	});

	test('keeps other pods off the API port, and starts the pods after the policies', async () => {
		const stack = await makeStack('EksApiPolicy');
		const compute = new EksCompute(stack as never, 'api');
		compute.apiIngress();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		const objects = manifestObjects(template);
		const controller = objects.find((o) => o.kind === 'ConfigMap');
		assert.deepStrictEqual(controller?.data, { 'enable-network-policy-controller': 'true' });
		const clusterPolicy = objects.find((o) => o.kind === 'ClusterNetworkPolicy');
		assert.strictEqual(clusterPolicy?.spec.tier, 'Admin');
		assert.deepStrictEqual(clusterPolicy.spec.subject.pods.podSelector, {
			matchLabels: { 'app.kubernetes.io/name': compute.workloadName },
		});
		assert.deepStrictEqual(clusterPolicy.spec.ingress, [
			{
				name: 'no-pod-to-api',
				action: 'Deny',
				from: [{ namespaces: {} }],
				ports: [{ portNumber: { protocol: 'TCP', port: 8080 } }],
			},
		]);
		const policy = objects.find((o) => o.kind === 'NetworkPolicy');
		assert.deepStrictEqual(policy?.spec.ingress, [{ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }] }]);

		const manifests = template.findResources('Custom::AWSCDK-EKS-KubernetesResource') as Record<string, Resource>;
		const idOf = (kind: string) =>
			Object.entries(manifests).find(([, m]) => stringify(m.Properties.Manifest).includes(`"${kind}"`))?.[0];
		const workload = manifests[idOf('Deployment') as string];
		assert.ok(
			workload.DependsOn?.includes(idOf('ClusterNetworkPolicy') as string),
			'pods start after the policies',
		);
		assert.ok(
			manifests[idOf('ClusterNetworkPolicy') as string].DependsOn?.includes(idOf('ConfigMap') as string),
			'the policies wait for the controller switch',
		);
		assert.ok(
			manifests[idOf('ClusterNetworkPolicy') as string].DependsOn?.includes(idOf('Namespace') as string),
			'the namespaced NetworkPolicy waits for its namespace',
		);
	});

	test('the binding waits for the rule that forwards to its target group', async () => {
		const stack = await makeStack('EksApiOrdering');
		const compute = new EksCompute(stack as never, 'api');
		const ingress = compute.apiIngress();
		assert.ok(ingress?.kind === 'load-balancer');
		ingress.routePath('/cdk-blocks/api/orders');
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		const [ruleId] = Object.keys(template.findResources('AWS::ElasticLoadBalancingV2::ListenerRule'));
		const manifests = template.findResources('Custom::AWSCDK-EKS-KubernetesResource') as Record<string, Resource>;
		const binding = Object.values(manifests).find((m) =>
			stringify(m.Properties.Manifest).includes('TargetGroupBinding'),
		);
		assert.ok(binding?.DependsOn?.includes(ruleId), 'the binding depends on the listener rule');
	});

	test('a compute that serves API traffic needs a running pod', async () => {
		const stack = await makeStack('EksApiNoPods');
		const compute = new EksCompute(stack as never, 'api', { replicas: 0 });
		assert.throws(() => compute.apiIngress(), /serves API namespaces, so it needs a running pod/);
	});

	test('a compute without scaling installs no KEDA and keeps its fixed replicas', async () => {
		const stack = await makeStack('EksNoScaling');
		const compute = new EksCompute(stack as never, 'worker', { replicas: 3 });
		compute.finalize();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.resourceCountIs('Custom::AWSCDK-EKS-HelmChart', 0);
		assert.strictEqual(addonCount(template, 'metrics-server'), 0);
		assert.ok(!('replicas' in (manifestObjects(template).find((o) => o.kind === 'Deployment')?.spec ?? {})));
		// The fixed count is a patch after the Deployment, not part of its applied manifest.
		assert.deepStrictEqual(replicasPatches(template), [
			{ resource: `deployment/${compute.workloadName}`, apply: { spec: { replicas: 3 } }, restore: {} },
		]);
	});

	test('scales on CPU with KEDA and metrics-server, and leaves replicas to KEDA', async () => {
		const stack = await makeStack('EksCpuScaling');
		const compute = new EksCompute(stack as never, 'api', { scaling: { minInstances: 2, maxInstances: 6 } });
		compute.finalize();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.hasResourceProperties('Custom::AWSCDK-EKS-HelmChart', {
			Chart: 'keda',
			Repository: 'https://kedacore.github.io/charts',
			Namespace: 'keda',
		});
		template.hasResourceProperties('AWS::EKS::Addon', { AddonName: 'metrics-server' });
		const objects = manifestObjects(template);
		const deployment = objects.find((o) => o.kind === 'Deployment');
		assert.ok(deployment, 'the Deployment is applied');
		assert.ok(!('replicas' in deployment.spec), 'KEDA owns the pod count');
		assert.deepStrictEqual(replicasPatches(template), [], 'no count patch: moving to KEDA keeps the running count');
		const scaled = objects.find((o) => o.kind === 'ScaledObject');
		assert.deepStrictEqual(scaled?.spec.scaleTargetRef, { name: compute.workloadName });
		assert.strictEqual(scaled?.spec.minReplicaCount, 2);
		assert.strictEqual(scaled?.spec.maxReplicaCount, 6);
		assert.deepStrictEqual(scaled?.spec.triggers, [
			{ type: 'cpu', metricType: 'Utilization', metadata: { value: '65' } },
		]);
		assert.ok(!objects.some((o) => o.kind === 'TriggerAuthentication'), 'no queue, no queue authentication');
	});

	test("scales on each owned queue's depth, read by KEDA's operator through Pod Identity", async () => {
		const stack = await makeStack('EksQueueScaling');
		const compute = new EksCompute(stack as never, 'worker', { scaling: { minInstances: 0, maxInstances: 4 } });
		const scoped = new Scope('jobs', { parent: stack as never });
		scoped._compute = compute;
		new AsyncJob(scoped as never, 'reports', { handler: async () => {}, trackStatus: false });
		compute.finalize();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		// No CPU signal, so no metrics-server.
		assert.strictEqual(addonCount(template, 'metrics-server'), 0);
		const objects = manifestObjects(template);
		const scaled = objects.find((o) => o.kind === 'ScaledObject');
		assert.strictEqual(scaled?.spec.minReplicaCount, 0);
		assert.strictEqual(scaled?.spec.triggers.length, 1);
		const [trigger] = scaled?.spec.triggers ?? [];
		assert.strictEqual(trigger.type, 'aws-sqs-queue');
		assert.strictEqual(trigger.metadata.queueLength, '100');
		assert.strictEqual(trigger.metadata.scaleOnInFlight, 'true');
		assert.deepStrictEqual(trigger.authenticationRef, { name: compute.workloadName });
		const auth = objects.find((o) => o.kind === 'TriggerAuthentication');
		assert.deepStrictEqual(auth?.spec, { podIdentity: { provider: 'aws', identityOwner: 'keda' } });
		// The operator's role reads the queue's attributes, and Pod Identity maps it to keda/keda-operator.
		template.hasResourceProperties('AWS::EKS::PodIdentityAssociation', {
			Namespace: 'keda',
			ServiceAccount: 'keda-operator',
		});
		template.hasResourceProperties('AWS::IAM::Policy', {
			PolicyDocument: {
				Statement: Match.arrayWith([Match.objectLike({ Action: 'sqs:GetQueueAttributes' })]),
			},
		});
		template.hasResourceProperties('AWS::IAM::Role', {
			AssumeRolePolicyDocument: {
				Statement: Match.arrayWith([
					Match.objectLike({
						Principal: { Service: 'pods.eks.amazonaws.com' },
						Action: Match.arrayWith(['sts:AssumeRole', 'sts:TagSession']),
						Condition: Match.objectLike({ ArnLike: { 'aws:SourceArn': Match.anyValue() } }),
					}),
				]),
			},
			Description: Match.stringLikeRegexp('KEDA operator'),
		});
	});

	test('keeps the minimum in the Deployment when the strategy has no trigger', async () => {
		const stack = await makeStack('EksNoTrigger');
		// A queue-depth strategy on a compute with no queue: KEDA would have nothing to follow.
		const compute = new EksCompute(stack as never, 'api', {
			scaling: { minInstances: 3, maxInstances: 5, strategy: { on: 'queue-depth', backlogPerInstance: 10 } },
		});
		compute.finalize();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		assert.ok(
			!manifestObjects(template).some((o) => o.kind === 'ScaledObject'),
			'no ScaledObject without a trigger',
		);
		assert.deepStrictEqual(
			replicasPatches(template).map((p) => p.apply),
			[{ spec: { replicas: 3 } }],
		);
	});

	test('rejects scaling to zero when the strategy gives KEDA no trigger', async () => {
		const stack = await makeStack('EksEmptyStrategy');
		const compute = new EksCompute(stack as never, 'worker', {
			scaling: { minInstances: 0, maxInstances: 2, strategy: [] },
		});
		const scoped = new Scope('jobs', { parent: stack as never });
		scoped._compute = compute;
		new AsyncJob(scoped as never, 'reports', { handler: async () => {}, trackStatus: false });
		assert.throws(() => compute.finalize(), /gives KEDA no trigger, so nothing would ever start a pod/);
	});

	test('grants KEDA queue reads only for queues a trigger reads', async () => {
		const stack = await makeStack('EksCpuOnlyQueue');
		const compute = new EksCompute(stack as never, 'worker', {
			scaling: { minInstances: 1, maxInstances: 3, strategy: { on: 'cpu', targetPercent: 50 } },
		});
		const scoped = new Scope('jobs', { parent: stack as never });
		scoped._compute = compute;
		new AsyncJob(scoped as never, 'reports', { handler: async () => {}, trackStatus: false });
		compute.finalize();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		// The KEDA operator's role and the policies attached to it (the execution
		// role reads its own queues, which isn't what this checks).
		const [kedaRole] = Object.keys(
			template.findResources('AWS::IAM::Role', {
				Properties: { Description: Match.stringLikeRegexp('KEDA operator') },
			}),
		);
		assert.ok(kedaRole, 'KEDA is installed for the CPU trigger');
		const statements = Object.values(template.findResources('AWS::IAM::Policy'))
			.filter((p) => JSON.stringify(p.Properties.Roles).includes(kedaRole))
			.flatMap((p) => p.Properties.PolicyDocument.Statement as { Action: unknown }[]);
		assert.ok(!statements.some((st) => [st.Action].flat().includes('sqs:GetQueueAttributes')));
		assert.ok(!manifestObjects(template).some((o) => o.kind === 'TriggerAuthentication'));
	});

	test('names the HPA after the workload, within 63 characters', async () => {
		const stack = await makeStack('EksHpaName');
		// Stack and compute IDs give workload names of 54, 55 and 63 characters.
		const prefix = 'ekshpaname-';
		for (const length of [54, 55, 63]) {
			const compute = new EksCompute(stack as never, 'w'.repeat(length - prefix.length), {
				scaling: { minInstances: 1, maxInstances: 3 },
			});
			assert.strictEqual(compute.workloadName.length, length);
			compute.finalize();
		}
		const scaled = manifestObjects(Template.fromStack(stack as unknown as cdk.Stack)).filter(
			(o) => o.kind === 'ScaledObject',
		);
		assert.strictEqual(scaled.length, 3);
		for (const object of scaled) {
			const hpa = object.spec.advanced.horizontalPodAutoscalerConfig;
			assert.strictEqual(hpa.name, object.metadata.name);
			assert.ok(hpa.name.length <= 63);
			// Scale-in removes at most one pod a minute, after a steady window.
			assert.deepStrictEqual(hpa.behavior.scaleDown, {
				stabilizationWindowSeconds: 300,
				policies: [{ type: 'Pods', value: 1, periodSeconds: 60 }],
			});
		}
	});

	test('installs KEDA once for several scaling computes', async () => {
		const stack = await makeStack('EksKedaOnce');
		const a = new EksCompute(stack as never, 'a', { scaling: { minInstances: 1, maxInstances: 3 } });
		const b = new EksCompute(stack as never, 'b', { scaling: { minInstances: 1, maxInstances: 3 } });
		a.finalize();
		b.finalize();
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		template.resourceCountIs('Custom::AWSCDK-EKS-HelmChart', 1);
		assert.strictEqual(addonCount(template, 'metrics-server'), 1);
		assert.strictEqual(manifestObjects(template).filter((o) => o.kind === 'ScaledObject').length, 2);
	});

	test('applies the container compute scaling rules', async () => {
		const stack = await makeStack('EksScalingRules');
		assert.throws(
			() =>
				new EksCompute(stack as never, 'both', { replicas: 2, scaling: { minInstances: 1, maxInstances: 2 } }),
			/set replicas or scaling, not both/,
		);
		assert.throws(
			() => new EksCompute(stack as never, 'bounds', { scaling: { minInstances: 3, maxInstances: 2 } }),
			/EKS compute '.*': scaling\.minInstances \(3\) must not exceed maxInstances \(2\)/,
		);
		const idle = new EksCompute(stack as never, 'idle', { scaling: { minInstances: 0, maxInstances: 2 } });
		assert.throws(() => idle.finalize(), /nothing would ever start a pod/);
	});

	test('ships container logs and pod metrics with the CloudWatch Observability add-on, once per cluster', async () => {
		const stack = await makeStack('EksObservability');
		new EksCompute(stack as never, 'a');
		new EksCompute(stack as never, 'b');
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		assert.strictEqual(addonCount(template, 'amazon-cloudwatch-observability'), 1);
		const [addon] = Object.values(
			template.findResources('AWS::EKS::Addon', { Properties: { AddonName: 'amazon-cloudwatch-observability' } }),
		) as Resource[];
		assert.strictEqual(addon.Properties.PodIdentityAssociations[0].ServiceAccount, 'cloudwatch-agent');
		assert.deepStrictEqual(JSON.parse(addon.Properties.ConfigurationValues), {
			applicationSignals: { enabled: false },
			otlp: { enabled: false },
			otelPrometheusMonitor: { enabled: false },
		});
		// The add-on writes to log groups created first, each with a retention and
		// removed with the stack: application, and the three others it writes.
		const groups = Object.entries(template.findResources('AWS::Logs::LogGroup') as Record<string, Resource>).filter(
			([, g]) => JSON.stringify(g.Properties?.LogGroupName ?? '').includes('/aws/containerinsights/'),
		);
		const suffixes = groups.map(
			([, g]) => JSON.stringify(g.Properties.LogGroupName).match(/\/([a-z]+)"\]\]\}$/)?.[1],
		);
		assert.deepStrictEqual(suffixes.sort(), ['application', 'dataplane', 'host', 'performance']);
		for (const [id, group] of groups) {
			assert.ok(group.Properties.RetentionInDays, `${id} has a retention`);
			assert.strictEqual((group as unknown as { DeletionPolicy?: string }).DeletionPolicy, 'Delete');
			assert.ok(addon.DependsOn?.includes(id), `the add-on waits for ${id}`);
		}
		template.hasResourceProperties('AWS::IAM::Role', {
			Description: Match.stringLikeRegexp('CloudWatch agent'),
			ManagedPolicyArns: Match.arrayWith([
				Match.objectLike({
					'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/CloudWatchAgentServerPolicy'])]),
				}),
			]),
			AssumeRolePolicyDocument: {
				Statement: Match.arrayWith([
					Match.objectLike({
						Principal: { Service: 'pods.eks.amazonaws.com' },
						Condition: Match.objectLike({ ArnLike: { 'aws:SourceArn': Match.anyValue() } }),
					}),
				]),
			},
		});
	});

	test("the dashboard section shows the compute's pods, API and logs", async () => {
		const stack = await makeStack('EksDashboard');
		const compute = new EksCompute(stack as never, 'api');
		const titles = (): string[] =>
			JSON.stringify(compute.dashboardSection('us-east-1')).match(
				/Pod (CPU|Memory) Utilization|Pod Container Restarts|API (Requests|Latency|Pod Health)[^"]*|Recent Errors/g,
			) ?? [];
		assert.deepStrictEqual(titles().sort(), [
			'Pod CPU Utilization',
			'Pod Container Restarts',
			'Pod Memory Utilization',
			'Recent Errors',
		]);
		const ingress = compute.apiIngress();
		assert.ok(ingress?.kind === 'load-balancer');
		ingress.routePath('/cdk-blocks/api/orders');
		assert.ok(titles().includes('API Pod Health'), 'API widgets once a path is routed');
		const section = JSON.stringify(compute.dashboardSection('us-east-1'));
		assert.match(section, /ContainerInsights/);
		// Utilization of the pod's own limit, not of the node.
		assert.match(section, /pod_cpu_utilization_over_pod_limit/);
		assert.match(section, /pod_memory_utilization_over_pod_limit/);
		// Recent Errors matches this Deployment's pods only, not a workload whose name starts with it.
		const pattern = new RegExp(`\\^${compute.workloadName}-\\[a-z0-9\\]\\+-\\[a-z0-9\\]\\+\\$`);
		assert.match(section, pattern);
	});

	test('under defaults.permissionsBoundary every role it creates carries the boundary and is in blocks-iam.json', async () => {
		const outdir = mkdtempSync(join(tmpDir, 'boundary-'));
		const app = new cdk.App({ outdir });
		const stack = await BlocksStack.create(app, 'EksBoundary', {
			backendHandlerPath: handlerPath,
			backendCDKPath: backendPath,
			defaults: { ...BlocksPresets.production, permissionsBoundary: GUARD_BOUNDARY },
			defaultComputeFactory: (root: unknown) => new LambdaCompute(root as never, 'DefaultCompute'),
		} as never);
		const compute = new EksCompute(stack as never, 'worker', { scaling: { minInstances: 1, maxInstances: 3 } });
		compute.apiIngress();
		compute.finalize();
		app.synth();
		const blocksStack = stack as unknown as cdk.Stack;
		const checked = assertEveryRoleBoundedAndReported(outdir, `${blocksStack.artifactId}.blocks-iam.json`);
		for (const role of ['BlocksEksCluster', 'BlocksEksKedaOperatorRole', 'BlocksEksCloudWatchAgentRole']) {
			assert.ok(
				checked.some((r) => r.includes(role)),
				`${role} was checked: ${checked}`,
			);
		}
	});

	test('rejects pod sizes Kubernetes would refuse', async () => {
		const stack = await makeStack('EksSizing');
		assert.throws(() => new EksCompute(stack as never, 'zero', { cpu: 0 }), /cpu \(size.vcpu\) must be a number of 0.001 or more/);
		assert.throws(() => new EksCompute(stack as never, 'mem', { memoryMiB: 1.5 }), /memoryMiB \(size.memory\) must be an integer/);
		assert.throws(() => new EksCompute(stack as never, 'rep', { replicas: -1 }), /replicas must be an integer/);
	});
});
