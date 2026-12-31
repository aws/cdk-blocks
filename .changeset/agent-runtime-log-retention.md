---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

Each Agent's AgentCore Runtime log group (`/aws/bedrock-agentcore/runtimes/<runtime id>-DEFAULT`) now follows `defaults.logRetention` and is deleted with the stack, like the app handler's log group. AgentCore creates the group itself on the first invocation, with no expiry, so before it kept the loop's output indefinitely and stayed after the stack was deleted. A stack deployed before this change keeps its existing group and gets the retention on the next deploy. Under `defaults.appIdentity` the group is left to the platform, with an info annotation, because a shared account's permissions boundary only lets the app write to it.
