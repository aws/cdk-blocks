---
"@aws-cdk-blocks/hosting": patch
"aws-cdk-blocks": patch
---

Fix updates of large sites behind the CloudFront door. With about 12,000 files per build, every update failed after the new build was already live, and its rollback failed too, because the deploy changed the S3 tags of both builds within a 5-minute limit. A deploy now tags only builds that earlier deploys replaced, and a failure to tag them no longer fails it. The build a deploy replaces is therefore tagged, and later expired, by the next deploy instead of the same one. The tagging also runs before the switch to the new build now, so it no longer delays the new server code after the switch.
