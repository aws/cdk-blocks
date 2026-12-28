---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

A Realtime client tries to reconnect within half a second after its WebSocket drops, where it used to wait 1 second, so it misses fewer messages. If that attempt fails it retries as before, with random waits added so clients that are cut off together do not reconnect together. When the server stays unreachable, the client now gives up after 6 attempts and 31 to 48 seconds, where it used to give up after 5 attempts and 31 seconds. While a server is down, a single client therefore comes back somewhat later than before: after 1 second of downtime it is connected again after about 1.9 seconds instead of 1.4, after 10 seconds after about 19 seconds instead of 16.

In a browser page the deployed client keeps trying for longer while the browser reports that it is offline: up to 13 attempts over 68 to 103 minutes, with an `onDisconnect('error')` for each failed one and a final one when it gives up. It tries again within half a second of coming back online. It used to give up after 31 seconds and stay disconnected until the app subscribed again.
