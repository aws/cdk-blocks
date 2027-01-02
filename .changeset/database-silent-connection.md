---
'@aws-cdk-blocks/bb-database': patch
'aws-cdk-blocks': patch
---

A database connection that goes silent, for example because a gateway or a database host vanished, is now closed after about eight seconds on Linux, or about 15 seconds when the server had already received the statement. The statement on it fails with `DatabaseErrors.ConnectionFailed`, and the next one gets a new connection. Before, it could wait for about 16 minutes, and five such connections stopped every statement of the instance. A statement that takes long on a working connection is not affected.
