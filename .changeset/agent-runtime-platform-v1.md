---
"@aws-cdk-blocks/bb-agent": patch
"aws-cdk-blocks": patch
---

Agents now run on AgentCore Runtime platform version V1. AgentCore creates new runtimes on V2 by default, where every session starts from one snapshot of the agent's memory: `crypto.randomUUID()` in a tool could return the same value in separate sessions, and new sessions could use the previous deploy's config. V1 runtimes also deploy in seconds instead of minutes. China Regions offer only V2, so no version is set there.

The first deploy after this upgrade is a full deploy, not a hotswap. It moves a runtime that was created on V2 to V1, in place and with the same ARN. If you run plain `cdk watch` or `cdk deploy --hotswap` on an existing stack, run one full `cdk deploy` first: until then CDK doesn't apply changes to the agent runtime. `npm run sandbox` does the full deploy for you. AWS bills V1 and V2 at different rates.
