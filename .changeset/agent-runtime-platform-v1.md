---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

Agents now pin AgentCore Runtime platform version V1. The first deploy of an agent creates its runtime in about 14 seconds, against about 240 on V2, the AgentCore default. The property is left out in China Regions, because V1 is not available there.

The first deploy after this upgrade is a full deploy, not a hotswap, and moves an existing V2 runtime to V1. AWS bills V1 and V2 at different rates, so the cost of a moved runtime changes. If you run plain `cdk watch` or `cdk deploy --hotswap` on an existing stack, run one full `cdk deploy` first: until then CDK doesn't apply changes to the agent runtime. `npm run sandbox` does the full deploy for you.
