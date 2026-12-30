---
"@aws-cdk-blocks/core": minor
"aws-cdk-blocks": minor
---

The logical ids of the VPC endpoints that CDK Blocks provisions are now fixed (`VpcGws3...`, `VpcIflogs...`), in a VPC you pass and in one CDK Blocks creates. Before, they contained a number that changed between synths, so a redeploy with no change could fail and roll back.

**Action required for a deployed stack that has these endpoints.** Its endpoints have the old ids. Until the app keeps those ids, every deploy with this version fails with `route table ... already has a route with destination-prefix-list-id ...` or `private-dns-enabled cannot be set because there is already a conflicting DNS domain ...`. Before you deploy:

1. List the deployed ids, once for each account and Region that has the stack. Replace `my-app-prod` with the name of the stack in CloudFormation. For a `BlocksBackend` in a nested stack, such as in an Amplify Gen 2 app, follow `VPC.md` instead:

   ```bash
   aws ec2 describe-vpc-endpoints \
     --filters Name=tag:aws:cloudformation:stack-name,Values=my-app-prod \
     --query "VpcEndpoints[].[VpcEndpointType,ServiceName,Tags[?Key=='aws:cloudformation:logical-id']|[0].Value]" \
     --output text
   ```

2. After `BlocksStack.create()` in `index.cdk.ts`, give each endpoint its deployed id, with one set of entries per deployed stack, under its name in CloudFormation. In a `cdk.Stage` that name is `<stage id>-<stack id>`, and in a `Pipeline` it is `<pipeline id>-<branch>-Stage-<stage name>-<stack id>`. If the name of a deployed stack is missing or misspelled, synth prints `has no deployed endpoint ids`, and the deploy fails. The key of an entry is `VpcGw` (gateway) or `VpcIf` (interface) plus the service name after the region, letters and digits only:

   ```typescript
   import * as cdk from 'aws-cdk-lib';

   const deployedEndpointIds: Record<string, Record<string, string>> = {
     'my-app-prod': {
       VpcGws3: 'VpcGwcomamazonawsTokenAWSRegion13s323FFB7BF',
       VpcIflogs: 'VpcIfTokenTOKEN223TokenTOKEN222logsTokenTOKEN224B141DAAD',
     },
   };
   const stackKey = blocksStack.stackName;
   const endpointIds = deployedEndpointIds[stackKey];
   if (!endpointIds) console.warn(`WARNING ${stackKey} has no deployed endpoint ids: if it is already deployed, add it`);
   for (const [id, logicalId] of Object.entries(endpointIds ?? {})) {
     const endpoint = blocksStack.node.tryFindChild(id)?.node.defaultChild as cdk.CfnResource | undefined;
     if (endpoint) endpoint.overrideLogicalId(logicalId);
     else console.warn(`WARNING ${stackKey} has no endpoint ${id}: check the key, or remove the entry`);
   }
   ```

3. Deploy. The endpoints are not replaced. If synth prints `has no endpoint`, the entry was not applied: correct its key, or remove it if CDK Blocks no longer creates that endpoint. Keep the other entries for as long as the stack exists.

New stacks need nothing. `VPC.md` has the full steps, also for one or more `BlocksBackend`s, in a stack or a nested stack, and for the same stack name in several accounts or Regions, under "Keep the Endpoint IDs of a Deployed Stack".

If you set `stableEndpointIds` in `defaults.vpc`, delete that line: the option is gone, so it is now a TypeScript error in an inline options object and ignored at runtime, and a stack deployed with `true` keeps its ids.
