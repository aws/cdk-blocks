---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

In a browser page the deployed Realtime client keeps trying to reconnect for longer while the browser reports that it is offline: up to 22 attempts, with waits of at most 7.5 minutes each and 68 to 103 minutes in total, and with no more `onDisconnect('error')` calls than online. It tries again within half a second of coming back online. Before, it gave up after the same few attempts as online and stayed disconnected until the app subscribed again. A subscription that is not confirmed yet still rejects `established` after at most 6 failed attempts, not counting one already under way, as it does online. The confirmed subscriptions on the connection keep trying, and a subscribe made while offline can start their attempts again.

The local client still stops after 6 attempts while offline, and starts again when the browser is back online.

These totals count only the waits between attempts. Each attempt adds the time it takes to fail, and as before the client sets no time limit for a connection that stalls without failing.
