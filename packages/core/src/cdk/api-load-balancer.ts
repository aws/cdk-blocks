// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The internal Application Load Balancer that serves a kind of load-balanced
 * compute's API namespaces, and the path rules that route each namespace to its
 * compute's target group.
 *
 * A backend has one such load balancer per compute kind (for example one for
 * every container compute), each created on the backend root the first time a
 * compute of that kind serves an API namespace. Each has one listener; a path
 * rule per namespace forwards to the target group of the compute that serves
 * it, and any other path gets a 404 from the load balancer itself. The shared
 * API gateway's VPC link and the CloudFront front door's VPC origins reach it
 * through the compute's `load-balancer` ingress (see `ComputeApiIngress`).
 *
 * @internal
 */

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';
import { API_LISTENER_PORTS } from './api-vpc-link.js';
import { getOrCreateOnRoot } from './root-registry.js';

/**
 * Port of the listener a load balancer's API namespaces share: the first port of
 * the listener range (the rest is reserved for listeners a single compute owns).
 */
export const API_RPC_LISTENER_PORT = API_LISTENER_PORTS.min;

/** Listener rule priorities ALB accepts. */
const MAX_RULE_PRIORITY = 50_000;

/** Listener rules an Application Load Balancer allows by default (an adjustable quota). */
const DEFAULT_RULES_PER_LOAD_BALANCER = 100;

/** Longest path pattern a listener rule condition accepts. */
const MAX_PATH_PATTERN_LENGTH = 128;

/** Options for {@link getOrCreateApiLoadBalancer}. @internal */
export interface ApiLoadBalancerOptions {
	/**
	 * Construct ID of the load balancer on the backend root. It also names the load
	 * balancer, so every call with the same ID gets the same load balancer; its
	 * security group is `${id}Sg` and its listener `Rpc`. Changing it replaces the
	 * deployed load balancer.
	 */
	readonly id: string;
	/** The VPC to create the load balancer in, when the first call creates it. */
	readonly vpc: ec2.IVpc;
	/** The subnets to place the load balancer in, when the first call creates it. */
	readonly subnets: ec2.SubnetSelection;
	/** Description of the load balancer's security group. */
	readonly description: string;
	/** The kind of compute behind it, as synth messages name it (for example `container`). */
	readonly computeKind: string;
	/** ID of the synth warning raised when its listener passes the default rule quota. */
	readonly ruleQuotaWarningId: string;
}

/** A load balancer from {@link getOrCreateApiLoadBalancer} and its shared listener. @internal */
export interface ApiLoadBalancer {
	readonly loadBalancer: elbv2.ApplicationLoadBalancer;
	readonly listener: elbv2.ApplicationListener;
	/** The listener's port ({@link API_RPC_LISTENER_PORT}). */
	readonly port: number;
	/**
	 * What its listener rules read from the options it was first created with: its
	 * ID, the compute kind and the rule quota warning. The VPC and subnets are left
	 * out, since only the first call's choice of them applies.
	 */
	readonly options: Pick<ApiLoadBalancerOptions, 'id' | 'computeKind' | 'ruleQuotaWarningId'>;
}

/**
 * The backend's API load balancer named `options.id`, with its shared listener:
 * created on the backend root the first time, and returned as is after that.
 *
 * @internal
 */
export function getOrCreateApiLoadBalancer(scope: Construct, options: ApiLoadBalancerOptions): ApiLoadBalancer {
	return getOrCreateOnRoot(scope, Symbol.for(`BLOCKS_API_LOAD_BALANCER:${options.id}`), (root) => {
		const { id, vpc, subnets, description, computeKind, ruleQuotaWarningId } = options;
		const securityGroup = new ec2.SecurityGroup(root, `${id}Sg`, { vpc, description, allowAllOutbound: false });
		const loadBalancer = new elbv2.ApplicationLoadBalancer(root, id, {
			vpc,
			internetFacing: false,
			vpcSubnets: subnets,
			securityGroup,
			// Headers that aren't valid HTTP are dropped here, before they reach a compute.
			dropInvalidHeaderFields: true,
		});
		// One listener for every API namespace on this load balancer; a path rule per
		// namespace forwards to its compute. Anything else — a path no compute
		// serves — gets a 404 from the load balancer itself.
		const listener = loadBalancer.addListener('Rpc', {
			port: API_RPC_LISTENER_PORT,
			protocol: elbv2.ApplicationProtocol.HTTP,
			open: false,
			defaultAction: elbv2.ListenerAction.fixedResponse(404, {
				contentType: 'application/json',
				messageBody: JSON.stringify({ error: 'Not Found' }),
			}),
		});
		return { loadBalancer, listener, port: API_RPC_LISTENER_PORT, options: { id, computeKind, ruleQuotaWarningId } };
	});
}

/**
 * Route `path` on `api`'s shared listener to `targetGroup`, for the compute
 * `scope`, and return the rule.
 *
 * The rule is a child of the listener named after the path alone
 * (`/cdk-blocks/api/render` → `Route-aws-blocks-api-render`, keyed by
 * {@link ruleIdentityPath}), so moving a namespace to another compute behind the
 * same load balancer updates the rule's target in place rather than replacing it:
 * a new rule couldn't take the priority the old one still holds until
 * CloudFormation deletes it. Its priority comes from {@link allocateRulePriority}.
 *
 * @internal
 */
export function addApiRoute(
	scope: Construct,
	api: ApiLoadBalancer,
	path: string,
	targetGroup: elbv2.IApplicationTargetGroup,
): elbv2.ApplicationListenerRule {
	if (path.length > MAX_PATH_PATTERN_LENGTH) {
		throw new Error(
			`API path '${path}' is ${path.length} characters; a load balancer rule matches at most ` +
				`${MAX_PATH_PATTERN_LENGTH}. Shorten the namespace's export name.`,
		);
	}
	const identity = ruleIdentityPath(path);
	return new elbv2.ApplicationListenerRule(api.listener, `Route${identity.replaceAll('/', '-')}`, {
		listener: api.listener,
		priority: allocateRulePriority(scope, api, path, identity),
		conditions: [elbv2.ListenerCondition.pathPatterns([path])],
		action: elbv2.ListenerAction.forward([targetGroup]),
	});
}

/**
 * A listener rule priority for `path`, derived from the path alone, so a
 * namespace keeps its rule's priority across deploys whatever namespaces come
 * and go (renumbering would update rules in place, and two rules can't hold one
 * priority even mid-update). Two paths that hash to the same priority on one
 * listener fail synth: shifting one to a free priority would make it depend on
 * its neighbours, and break a later deploy that removes or adds one. Warns once
 * the listener passes the load balancer's default rule quota. The priority is
 * hashed from `identity` ({@link ruleIdentityPath}), so it is the one the path
 * had before the `/cdk-blocks` rename; collisions still name `path`.
 */
function allocateRulePriority(scope: Construct, api: ApiLoadBalancer, path: string, identity: string): number {
	// Each priority keeps the path holding it and the path of the compute that routed it,
	// so a collision names both namespaces and where each one runs. Priorities are
	// unique per listener, so each load balancer keeps its own map.
	const taken = getOrCreateOnRoot(
		scope,
		Symbol.for(`BLOCKS_API_RULE_PRIORITIES:${api.options.id}`),
		() => new Map<number, { path: string; compute: string }>(),
	);
	const priority = 1 + (hashPath(identity) % MAX_RULE_PRIORITY);
	const holder = taken.get(priority);
	if (holder !== undefined) {
		throw new Error(
			`API paths '${holder.path}' (compute '${holder.compute}') and '${path}' (compute '${scope.node.path}') map to ` +
				`the same load balancer rule priority (${priority}). Rename one of the two namespace exports.`,
		);
	}
	taken.set(priority, { path, compute: scope.node.path });
	if (taken.size === DEFAULT_RULES_PER_LOAD_BALANCER + 1) {
		cdk.Annotations.of(api.listener).addWarningV2(
			api.options.ruleQuotaWarningId,
			`More than ${DEFAULT_RULES_PER_LOAD_BALANCER} ${api.options.computeKind} API namespaces share one load ` +
				`balancer, over its default quota of ${DEFAULT_RULES_PER_LOAD_BALANCER} listener rules: request an ` +
				'increase of "Rules per Application Load Balancer" before deploying.',
		);
	}
	return priority;
}

/** FNV-1a hash of a string — stable across processes and Node versions. */
function hashPath(value: string): number {
	let hash = 0x811c9dc5;
	for (const char of value) {
		hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
	}
	return hash;
}

/**
 * The path a listener rule's construct ID and priority are derived from: the
 * routed path with the `/cdk-blocks` prefix written as the pre-rename
 * `/aws-blocks`. Rules deployed before the rename keep their logical ID and
 * priority, so CloudFormation updates their path condition in place instead of
 * replacing them, which could fail with `PriorityInUse` if the replacement's
 * priority hashed onto a rule still deployed. The rule still matches `path`.
 */
function ruleIdentityPath(path: string): string {
	return path.startsWith('/cdk-blocks/') ? `/aws-blocks${path.slice('/cdk-blocks'.length)}` : path;
}
