// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// In a file, and so in a process, of its own: a static import would load the engine before `utils` is gone.
import assert from 'node:assert';
import { test } from 'node:test';
import pg from 'pg';
import { sql } from '../common/sql.js';
import { PgliteServer } from '../test-support/pglite-server.js';
import { DatabaseCore } from './index.js';
import { registerInternalAccess } from './internal.js';
import { roleDatabase, scopedDatabase } from './scoped.js';

test('with a pg that lacks what a flight uses, a scoped statement goes step by step', async () => {
	assert.ok(Reflect.deleteProperty(pg, 'utils'));
	const { PgEngine } = await import('../engines/pg-engine.js');

	const server = await PgliteServer.start(`
		CREATE ROLE member NOLOGIN;
		CREATE TABLE notes (id INT PRIMARY KEY, owner TEXT NOT NULL);
		INSERT INTO notes VALUES (1, 'alice'), (2, 'bob');
		ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
		GRANT ALL ON notes TO member;
		CREATE POLICY own ON notes TO member USING (owner = current_setting('request.jwt.claims', true)::jsonb ->> 'sub');
	`);
	const pool = new pg.Pool({ host: '127.0.0.1', port: server.port, user: 'postgres', password: 'x', max: 1 });
	const engine = new PgEngine({ kind: 'aurora', endpoint: '', role: '', getAuthToken: async () => '', pool });
	try {
		assert.deepStrictEqual(await engine.query('SELECT id FROM notes WHERE id > $1', [1]), [{ id: 2 }]);

		const core = new DatabaseCore({ engine: async () => engine });
		const parent = { cluster: { kind: 'aurora' as const, id: 'c' }, schemaName: 'public', fullId: 'app' };
		registerInternalAccess(parent, {
			engine: () => core.getEngine(),
			session: () => core.session(),
			simulateConflict: () => {},
			migrationsPath: undefined,
		});
		server.roundTrips.length = 0;
		const own = await roleDatabase(parent, 'member', { sub: 'alice' }).query(sql`SELECT id FROM notes`);
		assert.deepStrictEqual(own, [{ id: 1 }]);
		assert.deepStrictEqual(
			server.roundTrips.map((texts) => texts.length),
			[1, 1, 1, 1],
		);
		server.roundTrips.length = 0;
		const claim = sql`SELECT current_setting('request.jwt.claims')::jsonb ->> 'sub' AS sub`;
		assert.deepStrictEqual(await scopedDatabase(parent, { userId: 'bob' }).query(claim), [{ sub: 'bob' }]);
		assert.strictEqual(server.roundTrips.length, 4);
	} finally {
		await engine.destroy();
		await server.stop();
	}
});
