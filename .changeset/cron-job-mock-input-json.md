---
'@aws-cdk-blocks/bb-cron-job': patch
---

The local `CronJob` mock now passes the handler a JSON copy of `input`, as the deployed job does. The copy is taken when the `CronJob` is constructed and made fresh for each run, so a `Date` in `input` arrives as an ISO string and a `Map` or `Set` as `{}` in local dev too, a change to the object after construction is not seen, and a handler that mutates its input no longer changes the next run's.
