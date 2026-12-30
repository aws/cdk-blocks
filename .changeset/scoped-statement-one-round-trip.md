---
'@aws-cdk-blocks/bb-database': patch
'aws-cdk-blocks': patch
---

A single statement on `db.asUser()` or `db.asRole()`, also through Kysely, takes fewer network round trips on an `aurora` cluster and on an existing database with a connection string: one instead of four for an `INSERT`, `UPDATE`, `DELETE` or `MERGE` without `RETURNING`, and two instead of four for a statement that returns rows. After more than five idle seconds it is one more. The statement still runs only after the role and the claims are set. When the connection is lost under such a statement, it fails with `DatabaseErrors.ConnectionFailed` and is run again only when it is certain that it did not run.

A database connection that closes while a transaction begins no longer ends the Node.js process.
