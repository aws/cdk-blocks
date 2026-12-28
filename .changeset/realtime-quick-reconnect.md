---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

A Realtime client tries to reconnect within half a second after its WebSocket drops, where it used to wait 1 second, so it misses fewer messages. If that attempt fails it retries as before, with random waits added so clients that are cut off together do not reconnect together. When the server stays unreachable, the client now gives up after 6 attempts with waits of 31 to 48 seconds in total, where it used to give up after 5 attempts with waits of 31 seconds. While a server is down, a single client therefore comes back somewhat later than before: after 1 second of downtime it is connected again after about 1.9 seconds instead of 1.4, after 10 seconds after about 19 seconds instead of 16.

In a browser page the deployed client keeps trying for longer while the browser reports that it is offline: up to 22 attempts, with waits of at most 7.5 minutes each and 68 to 103 minutes in total, and with no more `onDisconnect('error')` calls than online. It tries again within half a second of coming back online. It used to give up after 5 attempts and stay disconnected until the app subscribed again. A subscription that is not confirmed yet still rejects `established` after at most 6 failed attempts, as it does online. The confirmed subscriptions on the connection keep trying, and a subscribe made while offline can start their attempts again.

These totals count only the waits between attempts. Each attempt adds the time it takes to fail, and as before the client sets no time limit for a connection that stalls without failing.

When two subscriptions on a channel use the same callback function, unsubscribing one no longer silences the other. The function is still called once per message, until every subscription that uses it has unsubscribed.
