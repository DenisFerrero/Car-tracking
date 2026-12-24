import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import postgres from "postgres";

export type Sql = postgres.Sql;
/** Queries inside sql.begin() */
export type Tx = postgres.TransactionSql;
/** A connection of the pool taken until release() */
export type ReservedSql = postgres.ReservedSql;

/** Limits of every session of the pool, in milliseconds (0 = none) */
export interface SessionTimeouts {
	statementMs: number;
	lockMs: number;
	idleInTransactionMs: number;
}

/**
 * Longest statement of the maintenance: removals of a device with its history on the compressed
 * chunks, retention policies, summaries of the days, copy of the personal data, compaction of
 * the cells of OpenCelliD
 */
export const MAINTENANCE_TIMEOUT_MS = 10 * 60e3;

/**
 * Deletes in the compressed chunks of a transaction: TimescaleDB stops a statement that
 * decompresses more than 100k rows, the history of a tracker over the months goes beyond
 */
export async function allowDecompression (tx: Tx): Promise<void> {
	await tx`SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0`;
}

/**
 * A legitimate long operation: for the rest of the transaction a statement may last
 * statementMs (0 = no limit) and the waits for a lock count only in that limit, instead of
 * the limits of the session
 */
export async function allowLongStatements (tx: Tx, statementMs: number): Promise<void> {
	await tx`SELECT set_config('statement_timeout', ${String(statementMs)}, true), set_config('lock_timeout', '0', true)`;
}

/**
 * Statements that can't run in a transaction (VACUUM), on a connection of their own with
 * statement_timeout raised to statementMs; the lock_timeout of the session stays, so that
 * nobody waits behind them for long. The connection goes back to the pool with the limits
 * of the session.
 */
export async function withLongStatements<T> (sql: Sql, statementMs: number, work: (connection: ReservedSql) => Promise<T>): Promise<T> {
	const connection = await sql.reserve();
	try {
		await connection`SELECT set_config('statement_timeout', ${String(statementMs)}, false)`;
		return await work(connection);
	} finally {
		// A broken connection is closed by the pool anyway
		await connection`RESET statement_timeout`.catch(() => {});
		connection.release();
	}
}

/** Class of the advisory lock of lockCount */
const COUNT_LOCK = 0x636f756e;

/**
 * In a transaction that counts the rows of a device or a user before adding one: the others that
 * do the same wait, or requests sent together would all pass the limit
 */
export async function lockCount (tx: Tx, id: number): Promise<void> {
	await tx`SELECT pg_advisory_xact_lock(${COUNT_LOCK}, ${id})`;
}

/** Connections of the pool */
export const POOL_SIZE = 10;

/**
 * Queries of one request at the same time at most (dashboards, summaries, distributions): a big
 * request leaves connections of the pool to the inserts of the trackers and to /healthz
 */
export const QUERY_CONCURRENCY = 3;

/**
 * Runs the works given to it at most `limit` at a time, the others wait in order. Only for
 * works that don't call it again (they would wait for themselves).
 */
export function limiter (limit: number = QUERY_CONCURRENCY): <T>(work: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async <T>(work: () => Promise<T>): Promise<T> => {
		// A place handed over by a work that ended keeps the count as it is
		if (active >= limit) await new Promise<void>(resolve => waiting.push(resolve));
		else active += 1;
		try {
			return await work();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active -= 1;
		}
	};
}

/**
 * Pool of connections. With timeouts (the backend) every session starts with those limits;
 * without them (scripts, tests) only the settings of the server apply.
 */
export function connect (url: string, timeouts: SessionTimeouts | null = null): Sql {
	return postgres(url, {
		max: POOL_SIZE,
		idle_timeout: 30,
		// BIGINT (cell ids, counters) as JS numbers: they stay below 2^53
		types: { bigint: { to: 20, from: [20], parse: (value: string) => Number(value), serialize: (value: number) => String(value) } },
		transform: { undefined: null },
		onnotice: () => {},
		// Parameters of the startup message: they hold from the first query of each connection
		...(timeouts ? {
			connection: {
				statement_timeout: timeouts.statementMs,
				lock_timeout: timeouts.lockMs,
				idle_in_transaction_session_timeout: timeouts.idleInTransactionMs
			}
		} : {})
	});
}

/**
 * At startup the database may not be there yet (the whole server restarted, the shared
 * PostgreSQL still starting): tries again with growing pauses (up to 15 s) for waitMs, then
 * gives up with the last error (the container restarts).
 */
export async function waitForDatabase (sql: Sql, onRetry: (error: unknown, delayMs: number) => void, waitMs = 120e3, firstDelayMs = 1000): Promise<void> {
	const deadline = Date.now() + waitMs;
	for (let delay = firstDelayMs; ; delay = Math.min(delay * 2, 15e3)) {
		try {
			await sql`SELECT 1`;
			return;
		} catch (error) {
			if (Date.now() + delay > deadline) throw error;
			onRetry(error, delay);
			await setTimeout(delay);
		}
	}
}

const MIGRATIONS = path.join(import.meta.dirname, "..", "migrations");

/**
 * Applies the migrations/*.sql files not applied yet, in name order, each one in a
 * transaction. An advisory lock serializes concurrent starts.
 */
export async function migrate (sql: Sql, log: (message: string) => void = console.log): Promise<void> {
	await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;

	const files = (await fs.readdir(MIGRATIONS)).filter(file => file.endsWith(".sql")).sort();
	await sql.begin(async tx => {
		// No limit: a migration may rewrite a large table, and another instance starting at the
		// same time waits here for the advisory lock until the first one is done
		await allowLongStatements(tx, 0);
		await tx`SELECT pg_advisory_xact_lock(727274)`;
		const applied = new Set((await tx<{ name: string }[]>`SELECT name FROM schema_migrations`).map(row => row.name));
		for (const file of files) {
			if (applied.has(file)) continue;
			log(`Applying migration ${file}`);
			await tx.unsafe(await fs.readFile(path.join(MIGRATIONS, file), "utf8"));
			await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
		}
	});
}
