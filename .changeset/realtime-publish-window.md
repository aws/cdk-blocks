---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

On AWS, `Realtime.publish()` to a channel with thousands of subscribers reaches the first subscribers much sooner and uses less memory, because it no longer prepares the delivery to every subscriber before it sends the first one. Cleaning up connections that are gone takes about half as many DynamoDB calls. Publishes that are started together, without awaiting each one, can arrive in a different order, as before; on a channel with more than 200 subscribers this is now more likely.
