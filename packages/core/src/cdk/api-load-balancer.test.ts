// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the per-compute-kind API load balancers (api-load-balancer.ts): one
 * load balancer per ID on the backend, each with its own listener and rule
 * priorities, and two of them in one VPC reached through the backend's single
 * VPC link and through one CloudFront VPC origin each.
 */

import assert from 'node:assert';
import { before, describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { addDirectApiBehaviors } from './api-direct-routes.js';
import { type ApiLoadBalancer, addApiRoute, getOrCreateApiLoadBalancer } from './api-load-balancer.js';
import { addLoadBalancerMethod, type LoadBalancerIngress } from './api-vpc-link.js';

before(() => {
	process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --conditions=cdk`;
});

/** A stack with a VPC that has public subnets (which CloudFront VPC origins need) and private ones. */
function setup(id: string) {
	const app = new cdk.App();
	const stack = new cdk.Stack(app, id);
	const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2, natGateways: 0 });
	const subnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };
	const balancer = (lbId: string, computeKind: string): ApiLoadBalancer =>
		getOrCreateApiLoadBalancer(stack, {
			id: lbId,
			vpc,
			subnets,
			description: `${computeKind} API load balancer`,
			computeKind,
			ruleQuotaWarningId: `test:${computeKind}-api-rule-quota`,
		});
	const targetGroup = (scopeId: string) =>
		new elbv2.ApplicationTargetGroup(stack, scopeId, { vpc, port: 8080, targetType: elbv2.TargetType.IP });
	return { stack, vpc, subnets, balancer, targetGroup };
}

function ingressOf(api: ApiLoadBalancer, vpc: ec2.IVpc, subnets: ec2.SubnetSelection): LoadBalancerIngress {
	return { kind: 'load-balancer', loadBalancer: api.loadBalancer, port: api.port, vpc, subnets, routePath: () => {} };
}

describe('getOrCreateApiLoadBalancer', () => {
	test('returns the same load balancer for the same ID', () => {
		const { stack, balancer } = setup('SameId');
		const first = balancer('ContainerApiLb', 'container');
		const second = balancer('ContainerApiLb', 'container');
		assert.strictEqual(first, second);
		Template.fromStack(stack).resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
	});

	test('creates an internal load balancer, its security group and one listener per ID', () => {
		const { stack, balancer } = setup('TwoIds');
		const container = balancer('ContainerApiLb', 'container');
		const kubernetes = balancer('KubernetesApiLb', 'kubernetes');
		assert.notStrictEqual(container.loadBalancer, kubernetes.loadBalancer);
		assert.strictEqual(container.port, 10_000);
		assert.strictEqual(kubernetes.port, 10_000);
		const template = Template.fromStack(stack);
		template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 2);
		template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 2);
		template.allResourcesProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal' });
		assert.ok(
			stack.node.tryFindChild('ContainerApiLbSg'),
			'the container load balancer has its own security group',
		);
		assert.ok(
			stack.node.tryFindChild('KubernetesApiLbSg'),
			'the kubernetes load balancer has its own security group',
		);
	});
});

describe('addApiRoute', () => {
	test('names the rule after the path and forwards it to the target group', () => {
		const { stack, balancer, targetGroup } = setup('Route');
		const api = balancer('ContainerApiLb', 'container');
		const rule = addApiRoute(stack, api, '/cdk-blocks/api/orders', targetGroup('Targets'));
		assert.strictEqual(rule.node.id, 'Route-aws-blocks-api-orders');
		assert.strictEqual(rule.node.scope, api.listener);
	});

	test('keeps rule priorities per load balancer, so one path routes on two of them', () => {
		const { stack, balancer, targetGroup } = setup('PerListener');
		const container = balancer('ContainerApiLb', 'container');
		const kubernetes = balancer('KubernetesApiLb', 'kubernetes');
		addApiRoute(stack, container, '/cdk-blocks/api/orders', targetGroup('ContainerTargets'));
		assert.doesNotThrow(() =>
			addApiRoute(stack, kubernetes, '/cdk-blocks/api/orders', targetGroup('KubernetesTargets')),
		);
	});

	test('fails synth when two paths on one load balancer hash to the same priority', () => {
		const { stack, balancer, targetGroup } = setup('Collision');
		const api = balancer('ContainerApiLb', 'container');
		addApiRoute(stack, api, '/cdk-blocks/api/orders428', targetGroup('First'));
		assert.throws(
			() => addApiRoute(stack, api, '/cdk-blocks/api/orders842', targetGroup('Second')),
			/'\/cdk-blocks\/api\/orders428' .* and '\/cdk-blocks\/api\/orders842' .* map to the same load balancer rule priority/,
		);
	});

	test('rejects a path longer than a rule condition accepts', () => {
		const { stack, balancer, targetGroup } = setup('TooLong');
		const api = balancer('ContainerApiLb', 'container');
		const path = `/cdk-blocks/api/${'a'.repeat(113)}`;
		assert.throws(
			() => addApiRoute(stack, api, path, targetGroup('Targets')),
			/129 characters; a load balancer rule matches at most 128/,
		);
	});
});

describe('two API load balancers in one VPC', () => {
	function twoBalancers() {
		const { stack, vpc, subnets, balancer } = setup('TwoBalancers');
		const container = ingressOf(balancer('ContainerApiLb', 'container'), vpc, subnets);
		const kubernetes = ingressOf(balancer('KubernetesApiLb', 'kubernetes'), vpc, subnets);
		return { stack, container, kubernetes };
	}

	test('the API gateway reaches both through one VPC link', () => {
		const { stack, container, kubernetes } = twoBalancers();
		const api = new apigateway.RestApi(stack, 'Api');
		addLoadBalancerMethod(
			api.root.addResource('orders'),
			container,
			'/cdk-blocks/api/orders',
			cdk.Duration.seconds(29),
		);
		addLoadBalancerMethod(
			api.root.addResource('reports'),
			kubernetes,
			'/cdk-blocks/api/reports',
			cdk.Duration.seconds(29),
		);
		const template = Template.fromStack(stack);
		template.resourceCountIs('AWS::ApiGatewayV2::VpcLink', 1);
		const targets = Object.values(template.findResources('AWS::ApiGateway::Method')).map((m) =>
			JSON.stringify(m.Properties.Integration?.IntegrationTarget),
		);
		assert.strictEqual(new Set(targets).size, 2, `each method names its own load balancer: ${targets}`);
	});

	test('CloudFront reaches each through its own VPC origin, on one distribution', () => {
		const { stack, container, kubernetes } = twoBalancers();
		const distribution = new cloudfront.Distribution(stack, 'Cdn', {
			defaultBehavior: { origin: new origins.HttpOrigin('example.com') },
		});
		addDirectApiBehaviors(
			distribution,
			[
				{ path: '/cdk-blocks/api/orders', ingress: container },
				{ path: '/cdk-blocks/api/invoices', ingress: container },
				{ path: '/cdk-blocks/api/reports', ingress: kubernetes },
			],
			{},
			{ limit: 25, source: 'managed' },
		);
		const template = Template.fromStack(stack);
		template.resourceCountIs('AWS::CloudFront::Distribution', 1);
		template.resourceCountIs('AWS::CloudFront::VpcOrigin', 2);
	});
});
