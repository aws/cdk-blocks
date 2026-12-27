---
"@aws-cdk-blocks/bb-realtime": patch
"aws-cdk-blocks": patch
---

A Realtime client tries to reconnect within half a second after its WebSocket drops, where it used to wait 1 second, so it misses fewer messages. If that attempt fails it retries as before, with random waits added so clients that are cut off together do not reconnect together. When the server stays unreachable, the client now gives up after 6 attempts and 31 to 47 seconds, where it used to give up after 5 attempts and 31 seconds. While a server is down, a single client therefore comes back somewhat later than before: after 1 second of downtime it is connected again after about 1.9 seconds instead of 1.4, after 10 seconds after about 19 seconds instead of 16.

In a browser page the deployed client no longer gives up while the browser is offline. It makes no attempts and sends no final `onDisconnect('error')` in that time, and tries again within half a second of coming back online. It used to give up after 31 seconds and stay disconnected until the app subscribed again.
