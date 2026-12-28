---
'@aws-cdk-blocks/bb-knowledge-base': patch
'aws-cdk-blocks': patch
---

`KnowledgeBase` with a local folder source now starts a new Bedrock ingestion job when a deploy adds, edits or deletes a document. Before, only the first deploy started a job, so Bedrock kept serving the old documents and `isSynced()` returned `true` from that first job. The `StartIngestion` call now carries a fingerprint of the uploaded content as its job description, so a deploy with unchanged documents leaves the template as it is and starts no job. If the previous ingestion job is still running, the deploy can fail at `StartIngestion`; deploy again once it finishes. An `s3://` source is unchanged: after you change its objects, start a sync yourself.
