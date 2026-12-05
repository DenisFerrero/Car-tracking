import { Readable } from "node:stream";
import type { PendingQuery, Row } from "postgres";
import { allowLongStatements, MAINTENANCE_TIMEOUT_MS } from "../db.ts";
import type { Sql } from "../db.ts";

// Exports of many positions (GPX / CSV of a period, copy of the personal data) sent while they
// are read: pages in time order (keyset on the time, no transaction left open while the
// client downloads), each page turned into text and handed to the response, which waits for
// the client before asking the next one. The memory stays at one page.

export const PAGE_ROWS = 5000;

export interface PageRange {
	/** First time included, as text of the database (exact to the microsecond), or a Date */
	from: string | Date | null;
	/** Last time included, as text of the database or a Date */
	to: string | Date | null;
	/**
	 * Statements of the maintenance: no lock_timeout, up to 10 minutes (the history over the
	 * compressed chunks); otherwise the limits of the session
	 */
	long?: boolean;
}

/** Positions of a device in time order, a page at a time; columns: a fragment of sql`` */
export async function * positionPages<T extends Row> (sql: Sql, deviceId: number, columns: PendingQuery<Row[]>, range: PageRange,
	pageRows = PAGE_ROWS): AsyncGenerator<T[]> {
	// Exclusive bound after the first page: the time of its last row as text
	let after: string | null = null;
	for (;;) {
		const query = (q: Sql) => q<(T & { cursor: string })[]>`
			SELECT ${columns}, time::text AS cursor FROM positions
			WHERE device_id = ${deviceId}
				${after !== null ? q`AND time > ${after}::timestamptz` : range.from !== null ? q`AND time >= ${range.from}::timestamptz` : q``}
				${range.to !== null ? q`AND time <= ${range.to}::timestamptz` : q``}
			ORDER BY time LIMIT ${pageRows}`;
		const rows = range.long
			? await sql.begin(async tx => {
				await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
				return query(tx as unknown as Sql);
			})
			: await query(sql);
		if (rows.length > 0) {
			after = rows[rows.length - 1]!.cursor;
			yield rows.map(({ cursor: _cursor, ...row }) => row as unknown as T);
		}
		if (rows.length < pageRows) return;
	}
}

/** Text chunks as a stream for reply.send(): pulled only when the client takes them */
export function textStream (chunks: AsyncIterable<string>): Readable {
	return Readable.from((async function * () {
		for await (const chunk of chunks) if (chunk) yield Buffer.from(chunk, "utf8");
	})());
}
