// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * EKS Compute Test — the smallest app that proves a `kubernetes` compute works
 * on AWS.
 *
 * - `k8sApi` is an API namespace placed on the `kube` compute, so API Gateway
 *   reaches it through its VPC link and the EKS computes' internal load
 *   balancer, which routes to the pods.
 * - `kube-job` is an AsyncJob on the same compute: its pods poll the job's SQS
 *   queue and the handler writes where it ran to a KVStore.
 * - `api` stays on the default (serverless) compute. It submits the job and
 *   reads its result, so the test sees the job's effect from outside the pods.
 *
 * Every answer says whether it came from a pod (Kubernetes sets
 * `KUBERNETES_SERVICE_HOST` in every container) or from Lambda.
 *
 * The app runs in the persistent compute test VPC (`defaults.vpc.network`, see
 * index.cdk.ts), so a run adds no VPC of its own.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError, ApiNamespace, Scope } from '@aws-cdk-blocks/core';
import { Compute } from 'aws-cdk-blocks';
import { AsyncJob } from '@aws-cdk-blocks/bb-async-job';
import { KVStore } from '@aws-cdk-blocks/bb-kv-store';

// A short scope id: resource names derive from it and from the stack name.
const scope = new Scope('eks');

// Where the job handler records that it ran, read back through `api`.
const jobResults = new KVStore(scope, 'job-results');

// One pod on the backend's EKS Auto Mode cluster. No `scaling`: the default is
// one pod and no autoscaling, which is all this suite needs.
const kube = new Compute(scope, 'kube', {
  type: 'kubernetes',
  size: { vcpu: 0.5, memory: 1024 },
});

/** Which runtime served the call: a pod on the cluster, or a Lambda function. */
function whereAmI() {
  return {
    onKubernetes: process.env.KUBERNETES_SERVICE_HOST !== undefined,
    computeId: process.env.BLOCKS_COMPUTE_ID ?? null,
    serviceMode: process.env.BLOCKS_SERVICE_MODE ?? null,
    functionName: process.env.AWS_LAMBDA_FUNCTION_NAME ?? null,
  };
}

/** What the job handler stores, and `api.kubeJobGetResult` returns. */
export interface KubeJobResult {
  value: string;
  jobId: string;
  onKubernetes: boolean;
  computeId: string | null;
}

// ── On the kubernetes compute ───────────────────────────────────────────────

export const k8sApi = new ApiNamespace(
  scope,
  'k8sApi',
  () => ({
    async ping() {
      return whereAmI();
    },
    async echo(message: string) {
      return { message, onKubernetes: process.env.KUBERNETES_SERVICE_HOST !== undefined };
    },
  }),
  { compute: kube },
);

const kubeJob = new AsyncJob(scope, 'kube-job', {
  compute: kube,
  handler: async (payload: { key: string; value: string }, ctx) => {
    const { onKubernetes, computeId } = whereAmI();
    const result: KubeJobResult = { value: payload.value, jobId: ctx.jobId, onKubernetes, computeId };
    await jobResults.put(`kube-job:${payload.key}`, JSON.stringify(result));
  },
});

// ── On the default compute ──────────────────────────────────────────────────

/**
 * The calls that write or read state need the run's token: a random value the
 * suite makes for each run and hands to the deploy as `EKS_SMOKE_RUNNER_TOKEN`,
 * which index.cdk.ts registers as config. Like every config value it is in the
 * stack's config deployment, readable by principals in the stack's account; it
 * is never in the repo or the CI logs, and dies with the run's stack. A deploy
 * without one (a destroy synth, say) accepts no such call.
 */
function requireRunner(token: unknown): void {
  const expected = process.env.EKS_SMOKE_RUNNER_TOKEN;
  const matches =
    typeof token === 'string' &&
    expected !== undefined &&
    expected.length >= 32 &&
    timingSafeEqual(createHash('sha256').update(token).digest(), createHash('sha256').update(expected).digest());
  if (!matches) throw new ApiError('Unauthorized', 401, { name: 'Unauthorized' });
}

export const api = new ApiNamespace(scope, 'api', () => ({
  async whereAmI() {
    return whereAmI();
  },

  async kubeJobSubmit(token: string, key: string, value: string) {
    requireRunner(token);
    const { jobId } = await kubeJob.submit({ key, value });
    return { jobId };
  },

  async kubeJobGetResult(token: string, key: string): Promise<KubeJobResult | null> {
    requireRunner(token);
    const raw = await jobResults.get(`kube-job:${key}`);
    return raw ? JSON.parse(raw) : null;
  },
}));
