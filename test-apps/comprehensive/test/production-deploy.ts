// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Deploys without sandboxMode context — exercises the production GSI path
// (sequential UpdateTable instead of sandbox drop-and-recreate) for the stores
// on the default `indexProvisioning`; the 'with-table' stores create their
// indexes with the table.
import { deploy, destroy } from 'aws-cdk-blocks/scripts';

const backendPath = process.argv[2];

// Destroy any stale stack left by a previous failed run so we always
// exercise a full fresh deploy.
console.log('🧹 Destroying stale stack (if any)...');
try {
  await destroy({ cdkAppPath: backendPath, projectRoot: process.cwd() });
  console.log('   Stale stack destroyed.');
} catch {
  console.log('   No stale stack found.');
}

console.log('\n🚀 Deploying (production mode — no sandboxMode context)...');
console.log('   (GSI-manager indexes are created sequentially via UpdateTable)\n');

await deploy({ cdkAppPath: backendPath, projectRoot: process.cwd() });
