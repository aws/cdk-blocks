// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * VPC interface endpoints: the default Lambda (`api`), the `reports` Lambda and
 * the `worker` container (`containerApi`) must each resolve the SQS and
 * CloudWatch Logs hostnames to private addresses, i.e. to the VPC's private-DNS
 * interface endpoints, so their SQS and Logs calls use the endpoints and not the
 * NAT gateway. Without this a missing endpoint goes unnoticed: the calls still
 * succeed through the NAT gateway.
 *
 * In E2E Compute Smoke those are BlocksComputeTestVpc's permanent endpoints; in
 * E2E Compute Endpoints (`COMPUTE_SMOKE_PROVISION_ENDPOINTS=true`), the ones the
 * framework creates in the app stack. The S3 and DynamoDB gateway endpoints are
 * route-table entries with no DNS trace; the template tests in this app
 * (endpoints-template.test.ts) and in test-infra check those.
 *
 * Applies to every front door.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { ApiNamespaceClient } from 'aws-cdk-blocks/client';
import type { ComputeTestContext } from './context.js';

type EndpointAddresses = Record<string, string[]>;

// RFC 1918. A private-DNS interface endpoint answers with its ENIs' addresses in
// the VPC; without one, the hostname resolves to the service's public addresses.
const PRIVATE_IPV4 = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;

function assertThroughEndpoints(where: string, addresses: EndpointAddresses | undefined): void {
  assert.ok(addresses, `${where} reported no endpoint addresses`);
  for (const service of ['sqs', 'logs']) {
    const ips = addresses[service];
    assert.ok(ips?.length, `${where} resolved no address for ${service}`);
    for (const ip of ips) {
      assert.ok(!ip.startsWith('error:'), `${where}: looking up ${service} failed (${ip})`);
      assert.match(
        ip,
        PRIVATE_IPV4,
        `${where}: ${service} resolves to ${ip}, a public address, so its calls skip the VPC endpoint. ` +
          'Is the private-DNS interface endpoint missing from the VPC?',
      );
    }
  }
}

export function endpointDnsTests(ctx: ComputeTestContext) {
  /** The typed client calls `POST {ApiUrl}/{namespace}`, so a placed namespace runs on its own compute on every leg. */
  const endpointAddresses = (namespace: string) =>
    ApiNamespaceClient<{ endpointAddresses(): Promise<EndpointAddresses> }>(namespace, {
      url: ctx.apiUrl(),
    }).endpointAddresses();

  describe('VPC interface endpoints', () => {
    for (const [namespace, where] of [
      ['api', 'the default Lambda'],
      ['reports', 'the reports Lambda'],
      ['containerApi', 'the worker container'],
    ] as const) {
      test(`${where} resolves SQS and Logs to the VPC interface endpoints`, async () => {
        assertThroughEndpoints(where, await endpointAddresses(namespace));
      });
    }
  });
}
