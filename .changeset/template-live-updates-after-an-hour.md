---
"@aws-cdk-blocks/create-blocks-app": patch
"aws-cdk-blocks": patch
"@aws-cdk-blocks/bb-realtime": patch
---

Fix live updates stopping about an hour after loading the page in deployed apps created from the `default` and `react` templates. A page subscribed once, and when its access to the channel ended it showed no more changes from other tabs until it was reloaded. The page now asks for the channel again, waits longer after each failure, and reloads the list to show what it missed. The page learns that its access ended up to 9 minutes late, and shows the changes from that time then. In local development, a page that unsubscribes while the connection is down can now subscribe again; before, that subscription never became active.
