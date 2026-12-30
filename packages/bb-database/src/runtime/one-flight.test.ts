// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// A scoped statement over the real driver and PostgreSQL's wire protocol: what goes in one round trip, that it
// answers as the same steps one by one do, and what a lost connection leaves behind.
import assert from 'node:assert';
import { once } from 'node:events';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { type ApiError, isBlocksError } from '@aws-cdk-blocks/core';
import { type Generated, Kysely } from 'kysely';
import pg from 'pg';
import { type SqlQuery, sql } from '../common/sql.js';
import type { RowCountingEngine } from '../engines/handle.js';
import { PgEngine, type PgPoolClient } from '../engines/pg-engine.js';
import { causeChain, DatabaseErrors, pgErrorCode } from '../errors.js';
import { DatabaseDialect } from '../kysely.js';
import { type FatalError, PgliteServer } from '../test-support/pglite-server.js';
import type { ScopedDatabase } from '../types.js';
import { DatabaseCore } from './index.js';
import { registerInternalAccess } from './internal.js';
import { roleDatabase } from './scoped.js';

const SCHEMA = `
	CREATE ROLE member NOLOGIN;
	CREATE TABLE notes (id INT PRIMARY KEY, owner TEXT NOT NULL, n INT CHECK (n < 100), parent INT REFERENCES notes DEFERRABLE INITIALLY DEFERRED);
	ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
	GRANT ALL ON notes TO member;
	CREATE POLICY own ON notes TO member USING (owner = current_setting('request.jwt.claims', true)::jsonb ->> 'sub');
	CREATE FUNCTION add_note(note INT) RETURNS INT LANGUAGE sql AS $$ INSERT INTO notes VALUES (note, 'alice', 9) RETURNING id $$;
	CREATE VIEW adding WITH (security_invoker) AS SELECT add_note(9) AS id;
	GRANT SELECT ON adding TO member;
	CREATE SEQUENCE effects;
	GRANT ALL ON SEQUENCE effects TO member;
	CREATE FUNCTION conflict() RETURNS INT LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$;
`;
const SET = "SELECT set_config('role', $1, true), set_config('request.jwt.claims', $2, true)";
const ALL = sql`SELECT id, n FROM notes ORDER BY id`;
const ADD = sql`INSERT INTO notes VALUES (${9}, ${'alice'}, ${9})`;
const ADDED = 'INSERT INTO notes VALUES ($1, $2, $3)';

describe('a scoped statement in one flight', () => {
	let server: PgliteServer;
	let engine: PgEngine;
	let clients: pg.PoolClient[];

	before(async () => {
		server = await PgliteServer.start(SCHEMA);
	});
	after(() => server.stop());
	beforeEach(async () => {
		await server.db.exec(
			"TRUNCATE notes; INSERT INTO notes VALUES (1, 'alice', 1), (2, 'alice', 2), (3, 'bob', 3)",
		);
		mock.method(console, 'warn', () => {});
		mock.method(console, 'error', () => {});
		await connect();
	});
	afterEach(async () => {
		mock.restoreAll();
		mock.timers.reset();
		await engine.destroy();
	});

	async function connect(options: pg.PoolConfig = {}): Promise<void> {
		clients = [];
		const pool = new pg.Pool({
			host: '127.0.0.1',
			port: server.port,
			user: 'postgres',
			password: 'x',
			max: 1,
			...options,
		});
		pool.on('connect', (client) => clients.push(client));
		pool.on('error', () => {});
		engine = new PgEngine({ kind: 'aurora', endpoint: '', role: '', getAuthToken: async () => '', pool });
		// Opens the connection.
		await engine.query('SELECT 1');
		server.roundTrips.length = 0;
	}
	function as(role: string, on: RowCountingEngine = engine): ScopedDatabase {
		const core = new DatabaseCore({ engine: async () => on });
		const parent = { cluster: { kind: 'aurora' as const, id: 'c' }, schemaName: 'public', fullId: 'app' };
		registerInternalAccess(parent, {
			engine: () => core.getEngine(),
			session: () => core.session(),
			simulateConflict: () => {},
			migrationsPath: undefined,
		});
		return roleDatabase(parent, role, { sub: 'alice' });
	}
	/** The same engine without the one-flight path, so that every step waits for its answer. */
	const stepByStep = (): RowCountingEngine => Object.create(engine, { queryInOneFlight: { value: undefined } });
	const stored = async () => (await server.db.query('SELECT * FROM notes ORDER BY id')).rows;

	test('a write takes one round trip; a statement that can return rows two, with its COMMIT behind them; the role and the claims are bound values', async () => {
		assert.deepStrictEqual(await as('member').query(ALL), [
			{ id: 1, n: 1 },
			{ id: 2, n: 2 },
		]);
		assert.strictEqual((await as('member').execute(ADD)).rowCount, 1);
		const kysely = new Kysely<{ notes: { id: Generated<number>; n: number } }>({
			dialect: new DatabaseDialect(as('member')),
		});
		assert.deepStrictEqual(await kysely.selectFrom('notes').select('id').where('n', '>', 1).execute(), [
			{ id: 2 },
			{ id: 9 },
		]);
		assert.deepStrictEqual(server.roundTrips, [
			['BEGIN', SET, 'SELECT id, n FROM notes ORDER BY id'],
			['COMMIT'],
			['BEGIN', SET, ADDED, 'COMMIT'],
			['BEGIN', SET, 'select "id" from "notes" where "n" > $1'],
			['COMMIT'],
		]);
		server.roundTrips.length = 0;
		await as('member').query(sql`DELETE FROM notes WHERE id = ${9} RETURNING id`);
		assert.deepStrictEqual(server.roundTrips, [
			['BEGIN', SET, 'DELETE FROM notes WHERE id = $1 RETURNING id'],
			['COMMIT'],
		]);
	});

	const cases: Record<string, { query: SqlQuery; role?: string; roundTrips: number }> = {
		'a read': { query: ALL, roundTrips: 2 },
		'a write with RETURNING': { query: sql`UPDATE notes SET n = n + ${1} RETURNING id, n`, roundTrips: 2 },
		'a write without RETURNING': { query: sql`UPDATE notes SET n = n + ${1}`, roundTrips: 1 },
		'a write in a WITH': {
			query: sql`WITH gone AS (DELETE FROM notes WHERE n = ${1} RETURNING id) SELECT id FROM gone`,
			roundTrips: 2,
		},
		'a read in a WITH': { query: sql`WITH own AS (SELECT id FROM notes) SELECT id FROM own`, roundTrips: 2 },
		'a deferred constraint and RETURNING': {
			query: sql`INSERT INTO notes VALUES (${9}, ${'alice'}, ${9}, ${77}) RETURNING id`,
			roundTrips: 2,
		},
		'a refused row and RETURNING': {
			query: sql`INSERT INTO notes VALUES (${9}, ${'bob'}, ${9}) RETURNING id`,
			roundTrips: 2,
		},
		'a row that the policy refuses': {
			query: sql`INSERT INTO notes VALUES (${9}, ${'bob'}, ${9})`,
			roundTrips: 2,
		},
		'a duplicate key': { query: sql`INSERT INTO notes VALUES (${1}, ${'alice'}, ${9})`, roundTrips: 2 },
		'a check constraint': { query: sql`UPDATE notes SET n = 1000`, roundTrips: 2 },
		'an error after the first rows': { query: sql`SELECT 1 / (2 - n) AS q FROM notes`, roundTrips: 2 },
		'a syntax error': { query: sql`SELECT FROM WHERE`, roundTrips: 2 },
		'a role that does not exist': { query: ADD, role: 'nobody', roundTrips: 2 },
		'a constraint that is checked at COMMIT': {
			query: sql`INSERT INTO notes VALUES (${9}, ${'alice'}, ${9}, ${77})`,
			roundTrips: 2,
		},
		'two statements in one text': { query: sql`SELECT 1 AS a; SELECT 2 AS b`, roundTrips: 4 },
		'a parameter with no value': { query: sql`SELECT $1::int`, roundTrips: 4 },
		'too few parameters': { query: sql`SELECT ${1}::int + $2::int AS n`, roundTrips: 2 },
		'a statement that is not DML': { query: sql`SHOW request.jwt.claims`, roundTrips: 4 },
		'a parameter that cannot be serialized': {
			query: sql`SELECT ${{
				toPostgres() {
					throw new Error('no value');
				},
			}}`,
			roundTrips: 0,
		},
	};
	for (const [name, { query, role = 'member', roundTrips }] of Object.entries(cases)) {
		test(`${name}: the answer, the rows and the connection are those of the steps one by one`, async () => {
			const observe = async (on: RowCountingEngine) => {
				await server.db.exec(
					"TRUNCATE notes; INSERT INTO notes VALUES (1, 'alice', 1), (2, 'alice', 2), (3, 'bob', 3)",
				);
				server.roundTrips.length = 0;
				const scoped = as(role, on);
				const outcome = await scoped.query(query).then(
					(rows) => ({ rows }),
					(e: ApiError) => ({
						name: e.name,
						message: e.message,
						status: e.status,
						causes: causeChain(e.cause).map((cause) => [pgErrorCode(cause), cause.message]),
					}),
				);
				const taken = server.roundTrips.length;
				const session = await engine.query(
					"SELECT current_user, current_setting('request.jwt.claims', true) AS claims, now() = statement_timestamp() AS idle",
				);
				return { taken, seen: { outcome, stored: await stored(), session, connections: clients.length } };
			};
			const flight = await observe(engine);
			const steps = await observe(stepByStep());
			assert.deepStrictEqual(flight.seen, steps.seen);
			assert.strictEqual(flight.taken, roundTrips);
		});
	}

	test('a serialization conflict runs the whole statement again', async () => {
		mock.method(globalThis, 'setTimeout', (fn: () => void) => setImmediate(fn));
		await assert.rejects(as('member').query(sql`SELECT conflict()`), (e: unknown) =>
			isBlocksError(e, DatabaseErrors.SerializationFailure),
		);
		assert.strictEqual(server.roundTrips.filter((texts) => texts.includes('SELECT conflict()')).length, 4);
	});

	// `BEGIX` stands for any reason the server has to refuse the BEGIN, such as a cancel request that comes late.
	test('behind a BEGIN that fails, the statement does not run as the connection’s own role', async () => {
		server.replaceNext('BEGIN', 'BEGIX');
		await assert.rejects(as('member').execute(sql`DELETE FROM notes`));
		assert.strictEqual((await stored()).length, 3);
	});

	// 0 to 3: the server ends the connection at that step. 4: after the COMMIT, before its answer.
	for (let step = 0; step <= 4; step++) {
		test(`a connection lost after ${step} of the four steps: reported, never run twice, and the next statement works`, async () => {
			server.loseConnectionAfter(step);
			await assert.rejects(as('member').execute(ADD), (e: unknown) =>
				isBlocksError(e, DatabaseErrors.ConnectionFailed),
			);
			assert.strictEqual(server.roundTrips.length, 1);
			assert.strictEqual((await stored()).length, step === 4 ? 4 : 3);
			assert.strictEqual((await as('member').query(ALL)).length, step === 4 ? 3 : 2);
			assert.strictEqual(clients.length, 2);
		});
	}

	const TERMINATED: FatalError = { code: '57P01', routine: 'ProcessInterrupts' };

	// It is the first answer when nothing ran, and also when a gateway or a pooler dropped the answers before it.
	test('a session that PostgreSQL ended before the BEGIN: reported, and the flight is not sent again', async () => {
		server.loseConnectionAfter(0, TERMINATED);
		await assert.rejects(as('member').execute(ADD), (e: unknown) =>
			isBlocksError(e, DatabaseErrors.ConnectionFailed),
		);
		assert.strictEqual(server.roundTrips.length, 1);
		assert.strictEqual((await stored()).length, 3);
	});

	test('a pg that does not report the completed steps: the flight, which was committed, is not sent again', async () => {
		const [client] = clients as (pg.PoolClient & { connection: pg.Connection })[];
		for (const message of ['rowDescription', 'dataRow', 'commandComplete'])
			client.connection.removeAllListeners(message);
		server.loseConnectionAfter(4, TERMINATED);
		await assert.rejects(as('member').execute(ADD), (e: unknown) =>
			isBlocksError(e, DatabaseErrors.ConnectionFailed),
		);
		assert.strictEqual(server.roundTrips.length, 1);
		assert.strictEqual((await stored()).length, 4);
	});

	// A timer that is left keeps the process alive, and fires while the connection runs something else.
	test('with a query_timeout, no timer is left when a flight succeeds, fails or loses its connection', async () => {
		const query_timeout = 54_321;
		await engine.destroy();
		await connect({ query_timeout });
		const started = mock.method(globalThis, 'setTimeout').mock;
		const stopped = mock.method(globalThis, 'clearTimeout').mock;

		await as('member').execute(ADD);
		await as('member').query(ALL);
		await assert.rejects(as('member').execute(ADD));
		server.loseConnectionAfter(0);
		await assert.rejects(as('member').execute(ADD));

		const timers = started.calls.filter((call) => call.arguments[1] === query_timeout).map(({ result }) => result);
		// Four flights, the COMMIT of the read and the ROLLBACK of the refused write.
		assert.strictEqual(timers.length, 6);
		const left = timers.filter((timer) => !stopped.calls.some((call) => call.arguments[0] === timer));
		assert.strictEqual(left.length, 0);
	});

	// PgBouncer answers like this when its server connection dies after the COMMIT ran.
	test('a pooler’s error in place of every answer: the flight, which was committed, is not sent again', async () => {
		for (const code of ['08P01', '57P01']) {
			await server.db.exec('DELETE FROM notes WHERE id = 9');
			server.roundTrips.length = 0;
			server.loseConnectionAfter(4, { code });
			await assert.rejects(as('member').execute(ADD), (e: unknown) =>
				isBlocksError(e, DatabaseErrors.ConnectionFailed),
			);
			assert.strictEqual(server.roundTrips.length, 1);
			assert.strictEqual((await stored()).length, 4);
		}
	});

	test('a cancel request that lands before the COMMIT: rolled back, and the connection is clean', async () => {
		server.replaceNext('COMMIT', "DO $$ BEGIN RAISE EXCEPTION 'canceled' USING ERRCODE = '57014'; END $$");
		await assert.rejects(as('member').execute(ADD), (e: unknown) => isBlocksError(e, DatabaseErrors.QueryFailed));
		assert.strictEqual((await stored()).length, 3);
		assert.strictEqual((await as('member').query(ALL)).length, 2);
		assert.strictEqual(clients.length, 1);
	});

	test('a session that ends at the COMMIT: not sent again, and the connection is not used again', async () => {
		server.loseConnectionAfter(3, TERMINATED);
		await assert.rejects(as('member').execute(ADD), (e: unknown) =>
			isBlocksError(e, DatabaseErrors.ConnectionFailed),
		);
		assert.strictEqual((await as('member').query(ALL)).length, 2);
		assert.deepStrictEqual(
			server.roundTrips.map((texts) => texts.length),
			[4, 3, 1],
		);
		assert.strictEqual(clients.length, 2);
	});

	// pg's parsers are one registry for the whole process, so an application can replace one.
	const INT4 = 23;
	const unreadable: Record<string, (db: ScopedDatabase) => Promise<unknown>> = {
		'UPDATE … RETURNING': (db) => db.query(sql`UPDATE notes SET n = ${50} WHERE id = 1 RETURNING n`),
		'WITH … UPDATE': (db) => db.query(sql`WITH w AS (UPDATE notes SET n = 50 RETURNING n) SELECT n FROM w`),
		'Kysely returningAll()': (db) =>
			new Kysely<{ notes: { id: number; n: number } }>({ dialect: new DatabaseDialect(db) })
				.updateTable('notes')
				.set({ n: 50 })
				.returningAll()
				.execute(),
		'SELECT of a function that writes': (db) => db.query(sql`SELECT add_note(${9}) AS id`),
		'SELECT FROM that function': (db) => db.query(sql`SELECT * FROM add_note(9)`),
		'VALUES with that function': (db) => db.query(sql`VALUES (add_note(9))`),
		'WITH and that function': (db) => db.query(sql`WITH w AS (SELECT add_note(9) AS id) SELECT id FROM w`),
		'TABLE of a view with that function': (db) => db.query(sql`TABLE adding`),
		'Kysely and that function': (db) =>
			new Kysely<{ adding: { id: number } }>({ dialect: new DatabaseDialect(db) })
				.selectFrom('adding')
				.selectAll()
				.execute(),
	};
	for (const [name, run] of Object.entries(unreadable)) {
		test(`${name}, and a type parser that throws: rolled back, with the error of the steps one by one`, async () => {
			const before = await stored();
			const observe = async (on: RowCountingEngine) => {
				const original = pg.types.getTypeParser(INT4);
				pg.types.setTypeParser(INT4, () => {
					throw new Error('cannot parse');
				});
				try {
					const e = await run(as('member', on)).then(
						() => assert.fail('the parser threw'),
						(error: Error) => error,
					);
					return [e.name, e.message, (e.cause as Error).message];
				} finally {
					pg.types.setTypeParser(INT4, original);
				}
			};
			const flight = await observe(engine);
			assert.deepStrictEqual(await stored(), before);
			assert.deepStrictEqual(flight, await observe(stepByStep()));
			assert.strictEqual(flight[0], DatabaseErrors.QueryFailed);
			assert.strictEqual(clients.length, 1);

			await run(as('member'));
			assert.notDeepStrictEqual(await stored(), before, 'with the parsers of pg, the same call commits');
		});
	}

	const RETURNING = sql`INSERT INTO notes VALUES (${9}, ${'alice'}, ${9}) RETURNING id`;
	const losses: [string, number, number, FatalError | undefined, number][] = [
		['before any answer', 3, 0, undefined, 3],
		['after the first answers', 2, 0, TERMINATED, 3],
		['before the COMMIT runs', 0, 1, undefined, 3],
		['after the COMMIT, before its answer', 1, 1, undefined, 4],
	];
	for (const [name, statements, roundTrips, fatal, rows] of losses) {
		test(`a statement that returns rows, and a connection lost ${name}: reported and not run again`, async () => {
			server.loseConnectionAfter(statements, fatal, roundTrips);
			await assert.rejects(as('member').query(RETURNING), (e: unknown) =>
				isBlocksError(e, DatabaseErrors.ConnectionFailed),
			);
			assert.strictEqual(server.roundTrips.length, 1 + roundTrips);
			assert.strictEqual((await stored()).length, rows);
			assert.strictEqual((await as('member').query(ALL)).length, rows - 1);
		});
	}

	test('a flight that cannot be written fails that statement only', async () => {
		const [client] = clients as (pg.PoolClient & { connection: pg.Connection })[];
		const ended = once(client, 'end');
		client.connection.stream.cork = () => {
			throw new Error('no stream');
		};
		await assert.rejects(as('member').query(ALL), (e: unknown) => isBlocksError(e, DatabaseErrors.QueryFailed));
		// pg reports the closed connection to the flight here; unhandled, that ends the process.
		await ended;
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual((await as('member').query(ALL)).length, 2);
	});

	test('a pool whose clients take only text: the statement goes step by step', async () => {
		await engine.destroy();
		const statements: string[] = [];
		const query = async (text: string, params?: unknown[]): Promise<pg.QueryResult> => {
			assert.strictEqual(typeof text, 'string');
			statements.push(text);
			const { rows } = await server.db.query<pg.QueryResultRow>(text, params);
			return { rows, rowCount: rows.length, command: text.split(' ')[0], oid: 0, fields: [] };
		};
		const client: PgPoolClient = { query, release: () => {} };
		const pool = { connect: async () => client, query, end: async () => {} };
		engine = new PgEngine({ kind: 'aurora', endpoint: '', role: '', getAuthToken: async () => '', pool });
		assert.deepStrictEqual(await as('member').query(ALL), [
			{ id: 1, n: 1 },
			{ id: 2, n: 2 },
		]);
		assert.deepStrictEqual(statements, ['BEGIN', SET, 'SELECT id, n FROM notes ORDER BY id', 'COMMIT']);
	});

	test('after a pause the BEGIN of a write goes first, and once more on a new connection when the old one is dead', async () => {
		mock.timers.enable({ apis: ['Date'], now: Date.now() });
		mock.timers.tick(6000);
		await as('member').execute(ADD);
		assert.deepStrictEqual(server.roundTrips, [['BEGIN'], [SET, ADDED, 'COMMIT']]);

		mock.timers.tick(6000);
		server.roundTrips.length = 0;
		server.loseConnectionAfter(0);
		await as('member').execute(sql`DELETE FROM notes`);
		assert.deepStrictEqual(server.roundTrips, [['BEGIN'], ['BEGIN', SET, 'DELETE FROM notes', 'COMMIT']]);
	});

	test('after a pause the BEGIN of a statement that returns rows goes first too', async () => {
		mock.timers.enable({ apis: ['Date'], now: Date.now() });
		mock.timers.tick(6000);
		await as('member').query(ALL);
		assert.deepStrictEqual(server.roundTrips, [
			['BEGIN'],
			[SET, 'SELECT id, n FROM notes ORDER BY id'],
			['COMMIT'],
		]);
	});

	// A sequence stands for every effect that a rollback does not undo: a call of a Lambda function, dblink.
	test('a statement with an effect outside its transaction runs at most once when no answer arrives', async () => {
		for (const [query, ran] of [
			[sql`SELECT nextval('effects')`, 3],
			[sql`INSERT INTO notes VALUES (nextval('effects') + 100, 'alice', 1)`, 4],
		] as const) {
			await server.db.exec('ALTER SEQUENCE effects RESTART');
			await engine.destroy();
			await connect();
			server.loseConnectionAfter(ran);
			await assert.rejects(as('member').query(query), (e: unknown) =>
				isBlocksError(e, DatabaseErrors.ConnectionFailed),
			);
			assert.strictEqual(server.roundTrips.length, 1);
			const { rows } = await server.db.query("SELECT nextval('effects')::int AS next");
			assert.deepStrictEqual(rows, [{ next: 2 }]);
		}
	});

	// Node ends the process for an `error` event that nobody handles. The test runner reports it as a failure of the
	// test that opened the connection.
	test('a connection that ends while BEGIN is in flight does not end the process', async () => {
		await engine.destroy();
		await connect();
		server.loseConnectionAfter(0);
		const handle = await engine.beginTransaction();
		assert.deepStrictEqual(server.roundTrips, [['BEGIN'], ['BEGIN']]);
		await engine.rollbackTransaction(handle);
	});

	test('nor does one that ends as the pool hands it out', async () => {
		const begun = engine.beginTransaction();
		(clients[0] as pg.PoolClient & { connection: pg.Connection }).connection.stream.destroy(
			new Error('Connection terminated'),
		);
		await engine.rollbackTransaction(await begun);
	});
});
