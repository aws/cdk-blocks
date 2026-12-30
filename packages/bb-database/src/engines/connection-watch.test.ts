// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// A connection that goes silent: no FIN, no RST. The kernel's socket table is a stand-in here, because only a dropped
// packet makes the real one count retransmissions.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import { Socket } from 'node:net';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { isBlocksError } from '@aws-cdk-blocks/core';
import pg from 'pg';
import { DatabaseErrors } from '../errors.js';
import { PgliteServer } from '../test-support/pglite-server.js';
import { ConnectionWatch } from './connection-watch.js';
import { PgEngine } from './pg-engine.js';

const TABLE = '/proc/net/tcp';
const HEADER =
	'  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode                                                     ';
const hex = (n = 0, width = 4): string => n.toString(16).toUpperCase().padStart(width, '0');
/** The table's row of a socket: `retransmissions` in a row with no acknowledgement. */
const row = ({ localPort, remotePort }: Socket, retransmissions: number, server = '0100007F'): string =>
	`   7: 0100007F:${hex(localPort)} ${server}:${hex(remotePort)} 01 00000029:00000000 01:000000C8 ${hex(retransmissions, 8)} 30202904        0 2911604 2 00000000b9b6f1a1 20 4 30 10 -1`;

const ADD = 'INSERT INTO entries VALUES (1)';
const FIRST = { sql: "SELECT set_config('app.user', $1, true)", params: ['alice'] };

describe('a connection that goes silent', () => {
	let server: PgliteServer;
	let engine: PgEngine;
	let sockets: Socket[];
	/** What the kernel says about the first connection; every later one is healthy. */
	let table: () => string | Promise<string>;

	before(async () => {
		server = await PgliteServer.start('CREATE TABLE entries (id INT)');
	});
	after(() => server.stop());
	beforeEach(async () => {
		await server.db.exec('TRUNCATE entries');
		mock.method(console, 'warn', () => {});
		mock.method(console, 'error', () => {});
		mock.method(console, 'debug', () => {});
		mock.method(fs, 'readFile', async () => table());
		mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
		sockets = [];
		const pool = new pg.Pool({ host: '127.0.0.1', port: server.port, user: 'postgres', password: 'x', max: 1 });
		pool.on('connect', (client) => sockets.push(client.connection.stream as Socket));
		pool.on('error', () => {});
		engine = new PgEngine({ kind: 'aurora', endpoint: '', role: '', getAuthToken: async () => '', pool });
		await engine.query('SELECT 1');
		server.roundTrips.length = 0;
	});
	afterEach(async () => {
		for (const socket of sockets) socket.destroy();
		await engine.destroy();
		// The watch is the process's own, so its timer has to end with the clock of this test.
		await seconds(1);
		mock.restoreAll();
		mock.timers.reset();
	});

	const turn = () => new Promise((resolve) => setImmediate(resolve));
	async function seconds(count: number): Promise<void> {
		for (let i = 0; i < count; i++) {
			mock.timers.tick(1000);
			await turn();
		}
	}
	const arrived = async (roundTrips: number): Promise<void> => {
		while (server.roundTrips.length < roundTrips) await turn();
	};
	const ids = async () => (await server.db.query('SELECT id FROM entries')).rows;
	const saysOfFirst = (retransmissions: number) => () => [HEADER, row(sockets[0], retransmissions), ''].join('\n');
	const isConnectionFailed = (e: unknown): boolean => isBlocksError(e, DatabaseErrors.ConnectionFailed);

	const silent: Record<string, { run: () => Promise<unknown>; roundTrips: string[][]; stored: number }> = {
		'an execute()': { run: () => engine.execute(ADD), roundTrips: [[ADD]], stored: 1 },
		'a user-scoped write': {
			run: async () => engine.queryInOneFlight(FIRST, { sql: ADD, params: [] }),
			roundTrips: [['BEGIN', FIRST.sql, ADD, 'COMMIT']],
			stored: 1,
		},
	};
	for (const [name, { run, roundTrips, stored }] of Object.entries(silent)) {
		test(`${name} with no answer: the connection is closed, the statement is not sent again, the next one gets a new connection`, async () => {
			table = saysOfFirst(5);
			server.holdNextAnswer();
			const failed = assert.rejects(run(), isConnectionFailed);
			await arrived(1);
			await seconds(3);
			assert.strictEqual(sockets[0].destroyed, true);
			await failed;
			assert.deepStrictEqual(server.roundTrips, roundTrips);
			assert.strictEqual((await ids()).length, stored);
			assert.deepStrictEqual(await engine.query('SELECT 2 AS n'), [{ n: 2 }]);
			assert.strictEqual(sockets.length, 2);
		});
	}

	test('a BEGIN with no answer is sent again on a new connection, and the process lives', async () => {
		table = saysOfFirst(5);
		server.holdNextAnswer();
		const begun = engine.beginTransaction();
		await arrived(1);
		await seconds(3);
		assert.strictEqual(sockets[0].destroyed, true);
		await engine.rollbackTransaction(await begun);
		assert.deepStrictEqual(server.roundTrips, [['BEGIN'], ['BEGIN'], ['ROLLBACK']]);
	});

	test('a statement inside a transaction with no answer: reported, and the connection is not used again', async () => {
		table = saysOfFirst(5);
		const handle = await engine.beginTransaction();
		await seconds(2);
		server.holdNextAnswer();
		const failed = assert.rejects(engine.executeInTransaction(handle, ADD), isConnectionFailed);
		await arrived(2);
		await seconds(3);
		assert.strictEqual(sockets[0].destroyed, true);
		await failed;
		await engine.rollbackTransaction(handle);
		assert.deepStrictEqual(server.roundTrips, [['BEGIN'], [ADD]]);
		await server.db.exec('ROLLBACK');
		assert.deepStrictEqual(await engine.query('SELECT 2 AS n'), [{ n: 2 }]);
	});

	const live: Record<string, () => string> = {
		'whose text the server acknowledged': saysOfFirst(0),
		'after a short loss of packets': saysOfFirst(4),
		'that shares both ports with a dead connection to another server': () =>
			[HEADER, row(sockets[0], 9, '0200007F'), row(sockets[0], 0), ''].join('\n'),
		'on a system without the table': () => {
			throw new Error('ENOENT');
		},
	};
	for (const [name, says] of Object.entries(live)) {
		test(`a statement of ten minutes ${name} is left alone, with nothing else sent`, async () => {
			table = says;
			const answer = server.holdNextAnswer();
			const running = engine.query('SELECT 1 AS n');
			await arrived(1);
			await seconds(600);
			assert.strictEqual(sockets[0].destroyed, false);
			answer();
			assert.deepStrictEqual(await running, [{ n: 1 }]);
			assert.deepStrictEqual(server.roundTrips, [['SELECT 1 AS n']]);
			assert.strictEqual(sockets.length, 1);
		});
	}

	test('a tick that comes late, after the process was frozen, closes nothing', async () => {
		table = saysOfFirst(0);
		const answer = server.holdNextAnswer();
		const running = engine.query('SELECT 1 AS n');
		await arrived(1);
		await seconds(2);
		mock.timers.setTime(Date.now() + 600_000);
		await seconds(1);
		assert.strictEqual(sockets[0].destroyed, false);
		answer();
		assert.deepStrictEqual(await running, [{ n: 1 }]);
		assert.strictEqual(sockets.length, 1);
	});

	test('an answer that arrives while the table is read keeps the connection open', async () => {
		let reads = 0;
		const answer = server.holdNextAnswer();
		const running = engine.query('SELECT 1 AS n');
		await arrived(1);
		table = async () => {
			reads++;
			const text = saysOfFirst(5)();
			answer();
			await running;
			return text;
		};
		await seconds(3);
		await running;
		await turn();
		assert.strictEqual(reads, 1);
		assert.strictEqual(sockets[0].destroyed, false);
	});

	/** Another engine on the same server, with its one connection open. PGlite answers one connection at a time. */
	async function secondEngine(): Promise<{ other: PgEngine; socket: Socket }> {
		let socket: Socket | undefined;
		const pool = new pg.Pool({ host: '127.0.0.1', port: server.port, user: 'postgres', password: 'x', max: 1 });
		pool.on('connect', (client) => {
			socket = client.connection.stream as Socket;
		});
		pool.on('error', () => {});
		const other = new PgEngine({ kind: 'aurora', endpoint: '', role: '', getAuthToken: async () => '', pool });
		await other.query('SELECT 1');
		assert.ok(socket);
		server.roundTrips.length = 0;
		return { other, socket };
	}

	test('two engines with a quiet statement each share one read of the table per tick; one that is destroyed leaves the other watched', async () => {
		const { other, socket } = await secondEngine();
		let reads = 0;
		let says = saysOfFirst(0);
		table = () => {
			reads++;
			return says();
		};
		const [answerFirst, first] = [server.holdNextAnswer(), engine.query('SELECT 1 AS n')];
		await arrived(1);
		server.holdNextAnswer();
		const second = assert.rejects(other.execute(ADD), isConnectionFailed);
		await arrived(2);
		await seconds(3);
		assert.strictEqual(reads, 1);
		await seconds(5);
		assert.strictEqual(reads, 6);

		answerFirst();
		await first;
		await engine.destroy();
		says = () => [HEADER, row(socket, 5), ''].join('\n');
		await seconds(1);
		assert.strictEqual(socket.destroyed, true);
		await second;
		await other.destroy();
		engine = (await secondEngine()).other;
	});

	const reading: Record<string, () => string | Promise<string>> = {
		ends: () => '',
		fails: () => Promise.reject(new Error('EIO')),
	};
	for (const [name, end] of Object.entries(reading)) {
		test(`a read of the table that is still open causes no second one, and the watch goes on when it ${name}`, async () => {
			let finish = (): void => {};
			const open = new Promise<void>((resolve) => {
				finish = resolve;
			}).then(end);
			let reads = 0;
			table = () => {
				reads++;
				return reads === 1 ? open : saysOfFirst(5)();
			};
			server.holdNextAnswer();
			const failed = assert.rejects(engine.execute(ADD), isConnectionFailed);
			await arrived(1);
			await seconds(10);
			assert.strictEqual(reads, 1);
			finish();
			await turn();
			await seconds(1);
			assert.strictEqual(reads, 2);
			assert.strictEqual(sockets[0].destroyed, true);
			await failed;
		});
	}

	// The watch outlives every engine, so a socket that stayed in it would keep its timer running for good.
	const leaving: Record<string, () => Promise<unknown>> = {
		'whose statement was answered': () => engine.query('SELECT 1'),
		'whose client was thrown away': async () => {
			const handle = await engine.beginTransaction();
			sockets[0].destroy(new Error('Connection terminated'));
			await engine.rollbackTransaction(handle);
		},
		'whose engine was destroyed with a statement in flight': async () => {
			const answer = server.holdNextAnswer();
			const running = engine.query('SELECT 1');
			await arrived(1);
			const destroyed = engine.destroy();
			await seconds(2);
			answer();
			await Promise.all([running, destroyed]);
			engine = (await secondEngine()).other;
		},
	};
	for (const [name, leave] of Object.entries(leaving)) {
		test(`a connection ${name} leaves the watch, and the timer stops`, async () => {
			table = () => HEADER;
			await leave();
			const stopped = mock.method(globalThis, 'clearInterval');
			await seconds(1);
			assert.strictEqual(stopped.mock.callCount(), 1);
		});
	}

	test('the kernel writes its table in the form that these tests use', {
		skip: process.platform !== 'linux',
	}, async () => {
		mock.restoreAll();
		const mine = row(sockets[0], 0).trim().split(/ +/);
		let found: string[] | undefined;
		// A read is not a snapshot: when other sockets come and go meanwhile, it can miss a row.
		for (let read = 0; read < 20 && !found; read++) {
			const [header, ...rows] = (await fs.readFile(TABLE, 'utf8')).split('\n');
			assert.strictEqual(header.trim(), HEADER.trim());
			found = rows
				.map((line) => line.trim().split(/ +/))
				.find((cells) => cells[1] === mine[1] && cells[2] === mine[2]);
		}
		assert.ok(found, 'the connection has a row');
		assert.match(found[6], /^0{8}$/);
	});
});

test('the timer does not keep a script alive', () => {
	const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
	const before = timers();
	new ConnectionWatch().add(new Socket());
	assert.strictEqual(timers(), before);
});
