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
		assert.strictEqual(first.type, 'container');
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

	test('scopes both statements of the cluster role trust to this account and region', async () => {
		const stack = await makeStack('EksClusterRole');
		new EksCompute(stack as never, 'worker');
		const roles = Object.values(
			Template.fromStack(stack as unknown as cdk.Stack).findResources('AWS::IAM::Role'),
		) as Resource[];
		const statements = roles
			.flatMap((r) => r.Properties.AssumeRolePolicyDocument.Statement as Record<string, any>[])
			.filter((s) => s.Principal?.Service === 'eks.amazonaws.com');
		assert.deepStrictEqual(statements.map((s) => s.Action).sort(), ['sts:AssumeRole', 'sts:TagSession']);
		for (const statement of statements) {
			assert.ok(
				statement.Condition?.StringEquals?.['aws:SourceAccount'],
				`${statement.Action} has aws:SourceAccount`,
			);
			assert.ok(statement.Condition?.ArnLike?.['aws:SourceArn'], `${statement.Action} has aws:SourceArn`);
		}
	});

	test('adds the Pod Identity trust once, however many EKS computes there are', async () => {
		const stack = await makeStack('EksTrustOnce');
		new EksCompute(stack as never, 'a');
		new EksCompute(stack as never, 'b');
		const roles = Object.values(
			Template.fromStack(stack as unknown as cdk.Stack).findResources('AWS::IAM::Role'),
		) as Resource[];
		const statements = roles.flatMap(
			(r) => r.Properties.AssumeRolePolicyDocument.Statement as { Principal?: { Service?: unknown } }[],
		);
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
		assert.strictEqual(deployment.spec.replicas, 2);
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

	test('the binding waits for the rule that forwards to its target group', async () => {
		const stack = await makeStack('EksApiOrdering');
		const compute = new EksCompute(stack as never, 'api');
		const ingress = compute.apiIngress();
		assert.ok(ingress?.kind === 'load-balancer');
		ingress.routePath('/cdk-blocks/api/orders');
		const template = Template.fromStack(stack as unknown as cdk.Stack);
		const [ruleId] = Object.keys(template.findResources('AWS::ElasticLoadBalancingV2::ListenerRule'));
		const manifests = template.findResources('Custom::AWSCDK-EKS-KubernetesResource') as Record<string, Resource>;
		const binding = Object.values(manifests).find((m) => stringify(m.Properties.Manifest).includes('TargetGroupBinding'));
		assert.ok(binding?.DependsOn?.includes(ruleId), 'the binding depends on the listener rule');
	});

	test('a compute that serves API traffic needs a running pod', async () => {
		const stack = await makeStack('EksApiNoPods');
		const compute = new EksCompute(stack as never, 'api', { replicas: 0 });
		assert.throws(() => compute.apiIngress(), /serves API namespaces, so it needs a running pod/);
	});

	test('rejects pod sizes Kubernetes would refuse', async () => {
		const stack = await makeStack('EksSizing');
		assert.throws(() => new EksCompute(stack as never, 'zero', { cpu: 0 }), /cpu must be a number above 0/);
		assert.throws(() => new EksCompute(stack as never, 'mem', { memoryMiB: 1.5 }), /memoryMiB must be an integer/);
		assert.throws(() => new EksCompute(stack as never, 'rep', { replicas: -1 }), /replicas must be an integer/);
	});
});
