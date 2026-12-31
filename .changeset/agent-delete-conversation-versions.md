---
'@aws-cdk-blocks/bb-agent': patch
'aws-cdk-blocks': patch
---

`deleteConversation()` now deletes the conversation's session snapshots permanently, every stored version included. The session bucket is versioned, so before it only added a delete marker, and the snapshot, which holds the conversation's whole model history, stayed in the bucket as a noncurrent version until the bucket's noncurrent-version retention removed it (90 days by default). The local mock now removes them from disk too. Conversations deleted before this change keep their old versions until they expire.
