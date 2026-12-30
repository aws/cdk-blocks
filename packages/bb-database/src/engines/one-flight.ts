// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// A transaction written to a PostgreSQL connection without waiting for an answer to each step (DESIGN §4.5).
import pg from 'pg';

/** The messages that `pg.Client` hands to the query it runs. @types/pg does not declare them. */
interface QueryMessages {
	handleRowDescription(message: unknown): void;
	handleDataRow(message: unknown): void;
	handleCommandComplete(message: unknown, connection: pg.Connection): void;
	handleReadyForQuery(connection: pg.Connection): void;
	handleError(error: Error): void;
}

type WireValue = Buffer | string | null;

// What pg turns a parameter into; @types/pg does not declare it either.
const internals = pg as typeof pg & { utils: { prepareValue(value: unknown): WireValue } };

function hasInternals(): boolean {
	try {
		const query = new pg.Query({ text: '' }) as pg.Query & QueryMessages;
		// Opens no socket before connect().
		const connection = new pg.Connection();
		return [
			internals.utils.prepareValue,
			query.on,
			query.emit,
			query.handleRowDescription,
			query.handleDataRow,
			query.handleCommandComplete,
			query.handleReadyForQuery,
			connection.parse,
			connection.bind,
			connection.describe,
			connection.execute,
			connection.sync,
			connection.stream.cork,
			connection.stream.uncork,
		].every((method) => typeof method === 'function');
	} catch {
		return false;
	}
}

let available: boolean | undefined;

/**
 * The installed pg has everything that {@link OneFlight} uses. The application's lockfile picks the pg version, and
 * semver does not cover these internals. A method that is there but behaves differently is not noticed.
 */
export const canFly = (): boolean => {
	available ??= hasInternals();
	return available;
};

/** The steps of a flight, in the order the server runs them. */
export const Step = { begin: 0, first: 1, statement: 2, commit: 3 } as const;

/**
 * BEGIN, `first`, `statement` and, when `last` says so, COMMIT as one query of a `pg.Client`, in the extended
 * protocol with a single Sync at the end. The server skips everything between an error and the Sync, so no step
 * runs unless every step before it succeeded, BEGIN included. pg's own `pipeline` mode writes a Sync after each
 * query, and a statement behind a failed BEGIN then runs outside the transaction.
 */
export class OneFlight implements pg.Submittable, QueryMessages {
	/** The answer to `statement`, once the last step is answered. */
	readonly result: Promise<pg.QueryResult>;
	/**
	 * The step whose answer is awaited; after a server error, the one that failed. Until the flight is sent, the
	 * step it starts with: `Step.first` on a connection whose BEGIN is answered.
	 */
	step: number = Step.begin;
	/** Every step has run. A `result` that is rejected then has a row that a type parser refused. */
	answered = false;
	/** For `query_timeout`, pg wraps this in a function that stops its timer. */
	callback = (): void => {};
	private readonly messages: { sql: string; values: WireValue[] }[];
	private readonly statement: pg.Query & QueryMessages;

	/** Throws when a parameter cannot be serialized; nothing has been sent then. */
	constructor(
		first: { sql: string; params: unknown[] },
		statement: { sql: string; params: unknown[] },
		private readonly last: typeof Step.statement | typeof Step.commit,
		types: pg.CustomTypesConfig,
	) {
		this.messages = [{ sql: 'BEGIN', params: [] }, first, statement, { sql: 'COMMIT', params: [] }].map(
			({ sql, params }) => ({ sql, values: params.map(internals.utils.prepareValue) }),
		);
		const query = new pg.Query({ text: statement.sql, types }) as pg.Query & QueryMessages;
		this.statement = query;
		this.result = new Promise((resolve, reject) => {
			query.on('end', resolve);
			query.on('error', reject);
		});
		// When sending throws, nobody awaits the result, and pg still reports the lost connection to it.
		this.result.catch(() => {});
	}

	submit = (connection: pg.Connection): void => {
		connection.stream.cork();
		for (let step = this.step; step <= this.last; step++) {
			const { sql, values } = this.messages[step];
			connection.parse({ name: '', text: sql, types: [] }, true);
			connection.bind({ values }, true);
			if (step === Step.statement) connection.describe({ type: 'P' }, true);
			connection.execute(null, true);
		}
		connection.sync();
		connection.stream.uncork();
	};

	handleRowDescription(message: unknown): void {
		this.statement.handleRowDescription(message);
	}

	handleDataRow(message: unknown): void {
		if (this.step === Step.statement) this.statement.handleDataRow(message);
	}

	handleCommandComplete(message: unknown, connection: pg.Connection): void {
		if (this.step === Step.statement) this.statement.handleCommandComplete(message, connection);
		this.step++;
	}

	handleReadyForQuery(connection: pg.Connection): void {
		this.answered = true;
		this.callback();
		this.statement.handleReadyForQuery(connection);
	}

	// Not through the query's own handler, which reports the error of a type parser in place of this one.
	handleError(error: Error): void {
		this.callback();
		this.statement.emit('error', error);
	}
}
