// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * EKS Compute E2E — deploys the app (cdk-blocks/index.ts) behind API Gateway and
 * checks that a `kubernetes` compute serves an API namespace and runs an
 * AsyncJob:
 * - `k8sApi.ping` / `k8sApi.echo` answer from a pod: API Gateway → VPC link →
 *   the EKS computes' internal load balancer → the pod.
 * - `kube-job`, submitted through `api` on Lambda, runs on a pod and writes its
 *   result to a KVStore that `api` reads back.
 *
 * The first deploy creates the EKS Auto Mode cluster, and the stack can report
 * deployed before Auto Mode has a node for the pod, so the first calls retry
 * for several minutes.
 *
 * Local mode can't run a cluster, so it skips; the deployed run is the proof.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiNamespaceClient } from 'aws-cdk-blocks/client';

const ENV = process.env.BLOCKS_TEST_ENV || 'local';
// Only a sandbox deploy: sandbox-deploy.ts and sandbox-destroy.ts deploy no other stage.
const isDeployed = ENV === 'sandbox';
const __dirname = dirname(fileURLToPath(import.meta.url));
const appDir = join(__dirname, '..');
const backendPath = join(appDir, 'cdk-blocks', 'index.cdk.ts');
// The sandbox's CDK outputs document (core's `OUTPUTS_FILE`).
const outputsPath = join(appDir, '.cdk-blocks-sandbox', 'outputs.json');

// A pod needs a node first: Auto Mode launches one when the pod is scheduled,
// and on a new cluster that can take several minutes.
const FIRST_CALL_BUDGET_MS = 15 * 60_000;
const RETRY_MS = 10_000;
// The job's pod polls its queue once it is running, so with the API already
// answering from the same pod this is mostly queue latency; generous anyway.
const JOB_BUDGET_MS = 10 * 60_000;

/** Statuses the gateway or load balancer returns while no healthy pod is registered yet. */
const NO_HEALTHY_TARGET_STATUSES = new Set([500, 502, 503, 504]);

type WhereAmI = {
  onKubernetes: boolean;
  computeId: string | null;
  serviceMode: string | null;
  functionName: string | null;
};
type K8sApi = {
  ping(): Promise<WhereAmI>;
  echo(message: string): Promise<{ message: string; onKubernetes: boolean }>;
};
type KubeJobResult = { value: string; jobId: string; onKubernetes: boolean; computeId: string | null };
type Api = {
  whereAmI(): Promise<WhereAmI>;
  kubeJobSubmit(token: string, key: string, value: string): Promise<{ jobId: string }>;
  kubeJobGetResult(token: string, key: string): Promise<KubeJobResult | null>;
};

/** The stack's `ApiUrl` output, at the top level or under the stack's key. */
function readApiUrl(): string {
  const outputs: unknown = JSON.parse(readFileSync(outputsPath, 'utf-8'));
  const candidates = outputs && typeof outputs === 'object' ? [outputs, ...Object.values(outputs)] : [];
  for (const value of candidates) {
    if (value && typeof value === 'object' && 'ApiUrl' in value && typeof value.ApiUrl === 'string') return value.ApiUrl;
  }
  throw new Error(`No ApiUrl found in ${outputsPath}: ${JSON.stringify(outputs)}`);
}

/**
 * POST a raw JSON-RPC call to `{apiUrl}/{namespace}` until it answers with
 * anything but "no healthy target yet" (or a network error). The typed client
 * hides the HTTP status, so it can't tell a pod still starting from a real
 * error. Throws at once on any other status.
 */
async function waitForHealthyTarget(apiUrl: string, namespace: string, method: string): Promise<void> {
  const deadline = Date.now() + FIRST_CALL_BUDGET_MS;
  let lastFailure = 'no attempt';
  while (Date.now() < deadline) {
    let res: Response;
    try {
      res = await fetch(`${apiUrl}/${namespace}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: `${namespace}.${method}`, params: [], id: 1 }),
      });
    } catch (error) {
      // `fetch failed` (a TypeError) is a connection that never answered.
      if (!(error instanceof TypeError)) throw error;
      lastFailure = String(error);
      await sleep(RETRY_MS);
      continue;
    }
    const body = await res.text();
    if (res.ok) return;
    if (!NO_HEALTHY_TARGET_STATUSES.has(res.status)) throw new Error(`${namespace} answered ${res.status}: ${body}`);
    lastFailure = `${res.status} ${body}`;
    console.log(`  ${namespace} not ready yet (${lastFailure.slice(0, 120)}), retrying...`);
    await sleep(RETRY_MS);
  }
  throw new Error(`${namespace} not reachable within ${FIRST_CALL_BUDGET_MS / 1000}s: ${lastFailure}`);
}

// This run's token for the calls that write or read state, handed to the deploy
// and never printed.
const runnerToken = randomBytes(32).toString('hex');

let apiUrl: string | undefined;
function url(): string {
  if (!apiUrl) throw new Error('The stack is not deployed yet');
  return apiUrl;
}
const k8sApi = () => ApiNamespaceClient<K8sApi>('k8sApi', { url: url() });
const api = () => ApiNamespaceClient<Api>('api', { url: url() });

describe('EKS compute (apigateway front door)', { skip: !isDeployed && 'EKS compute tests require deployment — skipping in local mode.' }, () => {
  before(async () => {
    console.log(`🚀 Deploying ${ENV} (creates an EKS cluster on the first deploy, ~15 min)...\n`);
    execFileSync('npx', ['tsx', 'test/sandbox-deploy.ts', backendPath], {
      cwd: appDir,
      stdio: 'inherit',
      env: { ...process.env, NODE_OPTIONS: '', EKS_SMOKE_RUNNER_TOKEN: runnerToken },
    });
    console.log('\n✅ Deployed\n');
    apiUrl = readApiUrl();
    console.log(`📡 API URL: ${apiUrl}\n`);
    await waitForHealthyTarget(url(), 'api', 'whereAmI');
    await waitForHealthyTarget(url(), 'k8sApi', 'ping');
  });

  after(async () => {
    if (process.env.BLOCKS_SANDBOX_KEEP) return;
    console.log(`\n🗑  Destroying ${ENV} stack...`);
    try {
      execFileSync('npx', ['tsx', 'test/sandbox-destroy.ts', backendPath], {
        cwd: appDir,
        stdio: 'inherit',
        env: { ...process.env, NODE_OPTIONS: '' },
      });
      console.log('✅ Stack destroyed');
    } catch (error) {
      // node:test reports a throwing after hook but still exits 0 when every
      // test passed, so set the exit code: a failed destroy fails the run. (CI
      // keeps the stacks and destroys them in a step of its own.)
      process.exitCode = 1;
      console.log('⚠  Stack destroy failed — run test/sandbox-destroy.ts again, or the scheduled cleanup removes it');
      throw error;
    }
  });

  test('the default namespace runs on Lambda, not on the cluster', async () => {
    const where = await api().whereAmI();
    assert.strictEqual(where.onKubernetes, false);
    assert.ok(where.functionName, 'a Lambda function served it');
  });

  test('k8sApi.ping is served by a pod of the kubernetes compute', async () => {
    const where = await k8sApi().ping();
    assert.strictEqual(where.onKubernetes, true, 'KUBERNETES_SERVICE_HOST is set in the pod');
    assert.strictEqual(where.functionName, null, 'no Lambda function served it');
    assert.strictEqual(where.serviceMode, 'worker');
    assert.match(where.computeId ?? '', /kube/, `computeId: ${where.computeId}`);
  });

  test('k8sApi.echo returns its argument from the pod', async () => {
    const message = `hello-${randomUUID()}`;
    const reply = await k8sApi().echo(message);
    assert.deepStrictEqual(reply, { message, onKubernetes: true });
  });

  test('the calls that write or read state refuse a caller without the run token', async () => {
    await assert.rejects(api().kubeJobSubmit('not-the-token', randomUUID(), 'x'), (e: Error) => e.name === 'Unauthorized');
    await assert.rejects(api().kubeJobGetResult('not-the-token', randomUUID()), (e: Error) => e.name === 'Unauthorized');
  });

  test('an AsyncJob on the kubernetes compute runs on a pod and writes its result', async () => {
    const key = randomUUID();
    const value = `value-${key.slice(0, 8)}`;
    const { jobId } = await api().kubeJobSubmit(runnerToken, key, value);
    assert.ok(jobId, 'submit returned a job id');

    const deadline = Date.now() + JOB_BUDGET_MS;
    let result: KubeJobResult | null = null;
    while (!result && Date.now() < deadline) {
      result = await api().kubeJobGetResult(runnerToken, key);
      if (!result) await sleep(RETRY_MS);
    }
    assert.ok(result, `the job wrote no result within ${JOB_BUDGET_MS / 1000}s`);
    assert.strictEqual(result.value, value);
    assert.strictEqual(result.jobId, jobId);
    assert.strictEqual(result.onKubernetes, true, 'the job handler ran on a pod');
    assert.match(result.computeId ?? '', /kube/, `computeId: ${result.computeId}`);
  });
});
