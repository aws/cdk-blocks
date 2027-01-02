// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// An in-memory PGlite behind PostgreSQL's wire protocol, so that a test can use the real `pg` driver, count its
// round trips and lose a connection at a chosen statement.
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { PGlite } from '@electric-sql/pglite';

const message = (type: string, body: Buffer): Buffer => {
	const head = Buffer.alloc(5);
	head.write(type, 0, 'latin1');
	head.writeInt32BE(4 + body.length, 1);
	return Buffer.concat([head, body]);
};
const AUTHENTICATED = Buffer.concat([message('R', Buffer.alloc(4)), message('Z', Buffer.from('I'))]);
const SYNC = message('S', Buffer.alloc(0));

/** The statement text of a Query or a Parse message. */
function statementText(raw: Buffer): string | undefined {
	const type = String.fromCharCode(raw[0]);
	if (type === 'Q') return raw.toString('utf8', 5, raw.length - 1);
	if (type !== 'P') return undefined;
	const start = raw.indexOf(0, 5) + 1;
	return raw.toString('utf8', start, raw.indexOf(0, start));
}

/** The error that ends a connection. PostgreSQL names the `routine` that raised it; a pooler's own error has none. */
export interface FatalError {
	code: string;
	routine?: string;
}

function fatalError({ code, routine }: FatalError): Buffer {
	const fields = { S: 'FATAL', V: 'FATAL', C: code, M: 'the connection ends', ...(routine ? { R: routine } : {}) };
	const text = Object.entries(fields).map(([field, value]) => `${field}${value}\0`);
	return message('E', Buffer.from(`${text.join('')}\0`));
}

/** Every connection shares PGlite's one session, so a test uses one connection at a time. */
export class PgliteServer {
	/** The statements that arrived, one list per round trip. */
	readonly roundTrips: string[][] = [];
	private cut: { statements: number; fatal?: FatalError; roundTrips: number } | undefined;
	private held: Promise<void> | undefined;
	private replaced: { text: string; by: string } | undefined;
	private readonly sockets = new Set<Socket>();

	private constructor(
		readonly db: PGlite,
		private readonly server: Server,
	) {}

	static async start(schema: string): Promise<PgliteServer> {
		const db = new PGlite();
		await db.exec(schema);
		const server = createServer();
		const instance = new PgliteServer(db, server);
		server.on('connection', (socket) => instance.serve(socket));
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		return instance;
	}

	get port(): number {
		return (this.server.address() as AddressInfo).port;
	}

	/**
	 * Closes the connection once `statements` statements of the next round trip, or of the one after `roundTrips`
	 * others, have run. What has no COMMIT is rolled back, as a server does when a connection ends. The client gets
	 * no answer, or `fatal`: behind the answers to those statements when PostgreSQL raised it, in their place when a
	 * pooler did.
	 */
	loseConnectionAfter(statements: number, fatal?: FatalError, roundTrips = 0): void {
		this.cut = { statements, fatal, roundTrips };
	}

	/**
	 * The next round trip runs at once, and its answer waits until the returned function is called. Never called, the
	 * server has gone silent on that connection.
	 */
	holdNextAnswer(): () => void {
		let release = (): void => {};
		this.held = new Promise((resolve) => {
			release = resolve;
		});
		return release;
	}

	/** The next statement `text` reaches PostgreSQL as `by`. */
	replaceNext(text: string, by: string): void {
		this.replaced = { text, by };
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		await new Promise((resolve) => this.server.close(resolve));
		await this.db.close();
	}

	private serve(socket: Socket): void {
		this.sockets.add(socket);
		socket.on('close', () => this.sockets.delete(socket));
		socket.on('error', () => {});
		let received = Buffer.alloc(0);
		let started = false;
		let batch: Buffer[] = [];
		let work = Promise.resolve();
		socket.on('data', (chunk) => {
			received = Buffer.concat([received, chunk]);
			for (;;) {
				// The startup message has no type byte.
				const header = started ? 1 : 0;
				if (received.length < header + 4) return;
				const end = header + received.readInt32BE(header);
				if (received.length < end) return;
				const raw = received.subarray(0, end);
				received = received.subarray(end);
				if (!started) {
					started = true;
					socket.write(AUTHENTICATED);
					continue;
				}
				const type = String.fromCharCode(raw[0]);
				if (type === 'X') {
					socket.end();
					return;
				}
				batch.push(raw);
				if (type !== 'S' && type !== 'Q') continue;
				const messages = batch;
				batch = [];
				work = work.then(() => this.answer(socket, messages));
			}
		});
	}

	private async answer(socket: Socket, messages: Buffer[]): Promise<void> {
		if (socket.destroyed) return;
		const texts = messages.map(statementText).filter((text) => text !== undefined);
		this.roundTrips.push(texts);
		const sent = messages.map((raw) => {
			const { replaced } = this;
			if (!replaced || statementText(raw) !== replaced.text) return raw;
			this.replaced = undefined;
			const body = Buffer.from(`${replaced.by}\0`);
			return raw[0] === 0x51
				? message('Q', body)
				: message('P', Buffer.concat([Buffer.from([0]), body, Buffer.alloc(2)]));
		});
		const { cut } = this;
		if (!cut || cut.roundTrips-- > 0) {
			const { held } = this;
			this.held = undefined;
			const answers = await this.db.execProtocolRaw(Buffer.concat(sent));
			if (held) held.then(() => socket.write(answers));
			else socket.write(answers);
			return;
		}
		this.cut = undefined;
		// Execute ('E') and Query ('Q') are the messages that run a statement.
		let runs = 0;
		const completed = sent.filter((raw) => {
			const wanted = runs < cut.statements;
			if (raw[0] === 0x45 || raw[0] === 0x51) runs++;
			return wanted;
		});
		const answers = await this.db.execProtocolRaw(Buffer.concat([...completed, SYNC]));
		await this.db.exec('ROLLBACK');
		if (!cut.fatal) {
			socket.destroy();
			return;
		}
		// Without the ReadyForQuery that answers the Sync, 6 bytes.
		if (cut.fatal.routine) socket.write(answers.subarray(0, -6));
		socket.end(fatalError(cut.fatal));
	}
}
