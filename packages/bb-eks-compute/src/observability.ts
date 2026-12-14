// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * CloudWatch Dashboard widget builders for an EKS compute: the Kubernetes
 * counterparts of the container compute's ECS widgets. Pod metrics come from
 * Container Insights (the CloudWatch Observability add-on), in the
 * `ContainerInsights` namespace, where a Deployment's pods report under
 * `PodName` = the Deployment's name. Logs come from the add-on's Fluent Bit,
 * which writes every container's output to the cluster's `application` log group.
 */
import { Duration } from 'aws-cdk-lib';
import type { IWidget } from 'aws-cdk-lib/aws-cloudwatch';
import { GraphWidget, LogQueryWidget, Metric } from 'aws-cdk-lib/aws-cloudwatch';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/** Where a compute's pods report: the cluster, their namespace, and the Deployment's name. */
export interface EksWorkloadRef {
	readonly clusterName: string;
	readonly namespace: string;
	readonly workloadName: string;
}

/** The cluster's Container Insights log group that Fluent Bit writes container logs to. */
export function applicationLogGroupName(clusterName: string): string {
	return `/aws/containerinsights/${clusterName}/application`;
}

function podMetric(ref: EksWorkloadRef, metricName: string, statistic: string): Metric {
	return new Metric({
		namespace: 'ContainerInsights',
		metricName,
		dimensionsMap: { ClusterName: ref.clusterName, Namespace: ref.namespace, PodName: ref.workloadName },
		statistic,
		period: Duration.seconds(60),
	});
}

/**
 * Build health widgets for an EKS compute's pods: CPU and memory utilization
 * of their limits (equal to their requests), and container restarts. Returns two rows.
 */
export function buildEksHealthWidgets(ref: EksWorkloadRef, region: string): IWidget[][] {
	const cpu = new GraphWidget({
		title: 'Pod CPU Utilization',
		width: 12,
		height: 6,
		region,
		left: [podMetric(ref, 'pod_cpu_utilization_over_pod_limit', 'Average')],
	});
	const memory = new GraphWidget({
		title: 'Pod Memory Utilization',
		width: 12,
		height: 6,
		region,
		left: [podMetric(ref, 'pod_memory_utilization_over_pod_limit', 'Average')],
	});
	const restarts = new GraphWidget({
		title: 'Pod Container Restarts',
		width: 24,
		height: 6,
		region,
		left: [podMetric(ref, 'pod_number_of_container_restarts', 'Sum')],
	});
	return [[cpu, memory], [restarts]];
}

/**
 * Build API widgets for an EKS compute that serves API namespaces behind its
 * load balancer listener: requests and 5xx errors (from the pods and from the
 * load balancer itself), p99 latency, and healthy vs unhealthy pods. Returns two rows.
 */
export function buildEksApiWidgets(
	loadBalancer: elbv2.IApplicationLoadBalancer,
	targetGroup: elbv2.IApplicationTargetGroup,
	region: string,
): IWidget[][] {
	const period = Duration.seconds(60);
	const requests = new GraphWidget({
		title: 'API Requests and 5xx Errors',
		width: 12,
		height: 6,
		region,
		left: [targetGroup.metrics.requestCount({ period, label: 'Requests' })],
		right: [
			targetGroup.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period, label: 'Pod 5xx' }),
			loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, {
				period,
				label: 'Load balancer 5xx (all EKS APIs)',
			}),
		],
	});
	const latency = new GraphWidget({
		title: 'API Latency (p99)',
		width: 12,
		height: 6,
		region,
		left: [targetGroup.metrics.targetResponseTime({ period, statistic: 'p99', label: 'p99' })],
	});
	const targets = new GraphWidget({
		title: 'API Pod Health',
		width: 24,
		height: 6,
		region,
		left: [
			targetGroup.metrics.healthyHostCount({ period, label: 'Healthy' }),
			targetGroup.metrics.unhealthyHostCount({ period, label: 'Unhealthy' }),
		],
	});
	return [[requests, latency], [targets]];
}

/**
 * Build log widgets for an EKS compute: a recent-errors Logs Insights query over
 * its own pods' records in the cluster's application log group (pods are named
 * `<Deployment>-<hash>-<id>`), and the log group's volume. Returns one widget per row.
 */
export function buildEksLoggingWidgets(ref: EksWorkloadRef, region: string): IWidget[][] {
	const logGroupName = applicationLogGroupName(ref.clusterName);
	const logQuery = new LogQueryWidget({
		title: 'Recent Errors',
		width: 24,
		height: 6,
		region,
		logGroupNames: [logGroupName],
		queryLines: [
			'fields @timestamp, log',
			// A Deployment's pods are `<name>-<ReplicaSet hash>-<id>`, two dash-free
			// parts, so the anchored pattern matches this workload's pods and not those
			// of another workload whose name starts with this one.
			`filter kubernetes.namespace_name = "${ref.namespace}" and kubernetes.pod_name like /^${ref.workloadName}-[a-z0-9]+-[a-z0-9]+$/`,
			'filter log like /ERROR/ or log_processed.level = "error"',
			'sort @timestamp desc',
			'limit 20',
		],
	});
	const logVolume = new GraphWidget({
		title: 'Log Volume (cluster)',
		width: 24,
		height: 6,
		region,
		left: [
			new Metric({
				namespace: 'AWS/Logs',
				metricName: 'IncomingLogEvents',
				dimensionsMap: { LogGroupName: logGroupName },
				statistic: 'Sum',
				period: Duration.seconds(300),
			}),
		],
	});
	return [[logQuery], [logVolume]];
}
