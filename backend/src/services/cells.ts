import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import zlib from "node:zlib";
import type { FastifyBaseLogger } from "fastify";
import { allowLongStatements, MAINTENANCE_TIMEOUT_MS, withLongStatements } from "../db.ts";
import type { Sql } from "../db.ts";
import type { Cell } from "../protocol/protocol.ts";
import { readJson } from "./download.ts";

// Approximate position of the serving cells, for the points without a GNSS fix. Optional,
// from two sources, results (unknown cells included) cached in the table cells:
//  - OpenCelliD (opencellid.org, CC BY-SA 4.0): the cells of the countries OPENCELLID_MCC and
//    of those where the trackers have been in the last OPENCELLID_AUTO_DAYS days (a road trip
//    adds the countries crossed, within an hour), downloaded every OPENCELLID_REFRESH_DAYS days
//    with the free token of an account and looked up on the server: the cells the trackers see
//    never leave it. A country no longer wanted is deleted. The copy (opencellid_cells,
//    opencellid_imports) is in the dumps of homelab-edge without data (exclude_data): after a
//    restore it is empty and downloaded again;
//  - an MLS geolocate API (CELL_GEOLOCATION_URL: BeaconDB...) for the cells missing there:
//    their ids are sent to that service.

const RETRY_UNKNOWN_DAYS = 30;
const DAY_MS = 86400e3;
/** A failed download is tried again the next day (OpenCelliD: 2 downloads per file and day) */
const RETRY_DOWNLOAD_MS = DAY_MS;
/** Biggest file accepted (a large country, compressed) */
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024;
/** Longest download of a country */
const DOWNLOAD_TIMEOUT_MS = 30 * 60e3;
/**
 * Longest statement of an import: the COPY lasts as long as the download, then the cells of a
 * large country (about 1.5 million rows) are replaced
 */
const IMPORT_TIMEOUT_MS = DOWNLOAD_TIMEOUT_MS + 15 * 60e3;

export interface OpenCellIdSettings {
	token: string;
	/** Countries always kept */
	mcc: readonly string[];
	refreshDays: number;
	/** Countries seen by the trackers kept while seen in the last days (0 = only mcc) */
	autoDays: number;
	url: string;
}

/** Mobile country codes of a country (not the test networks 001, nor the international 9xx) */
const isCountry = (mcc: number): boolean => mcc >= 200 && mcc < 800;

export class Cells {
	readonly #sql: Sql;
	readonly #log: FastifyBaseLogger;
	readonly #url: string;
	readonly #openCellId: OpenCellIdSettings;
	readonly #inflight = new Set<string>();
	/** Countries of the cells seen since the last refresh */
	readonly #seen = new Set<number>();
	#importing: Promise<number> | null = null;

	constructor (sql: Sql, log: FastifyBaseLogger, url: string, openCellId: OpenCellIdSettings) {
		this.#sql = sql;
		this.#log = log;
		this.#url = url;
		this.#openCellId = openCellId;
	}

	get enabled (): boolean {
		return this.#url !== "" || this.#openCellId.token !== "";
	}

	/** Country of a cell: downloaded at the next refresh, if the automatic countries are on */
	seen (mcc: number): void {
		if (this.#openCellId.token && this.#openCellId.autoDays > 0 && isCountry(mcc)) this.#seen.add(mcc);
	}

	/** Resolves a cell in the background, if not cached yet */
	resolve (cell: Cell): void {
		if (!this.enabled) return;
		this.seen(cell.mcc);
		const key = `${cell.mcc}-${cell.mnc}-${cell.area}-${cell.id}`;
		if (this.#inflight.has(key)) return;
		this.#inflight.add(key);
		void this.#lookup(cell)
			.catch(error => this.#log.warn({ err: error }, "Cell geolocation failed"))
			.finally(() => this.#inflight.delete(key));
	}

	/**
	 * Downloads the countries whose copy is older than OPENCELLID_REFRESH_DAYS or missing
	 * (failures tried again the next day) and deletes those no longer wanted. Returns the cells
	 * imported; failures only logged
	 */
	async refreshIfStale (now = Date.now()): Promise<number> {
		if (!this.#openCellId.token || this.#importing) return 0;
		this.#importing = this.#refresh(now).finally(() => this.#importing = null);
		return this.#importing;
	}

	async #refresh (now: number): Promise<number> {
		const configured = this.#openCellId.mcc.map(Number);
		const countries = [...new Set([...configured, ...await this.#seenCountries(now)])];
		let total = 0;
		for (const mcc of countries) {
			const [state] = await this.#sql<{ attempted_at: Date; imported_at: Date | null }[]>`
				SELECT attempted_at, imported_at FROM opencellid_imports WHERE mcc = ${mcc}`;
			const fresh = state?.imported_at && now - state.imported_at.getTime() < this.#openCellId.refreshDays * DAY_MS;
			if (fresh || (state && now - state.attempted_at.getTime() < RETRY_DOWNLOAD_MS)) continue;
			await this.#sql`
				INSERT INTO opencellid_imports (mcc, attempted_at) VALUES (${mcc}, now())
				ON CONFLICT (mcc) DO UPDATE SET attempted_at = now()`;
			try {
				const cells = await this.#import(String(mcc));
				await this.#sql`UPDATE opencellid_imports SET imported_at = now(), cells = ${cells}, error = NULL WHERE mcc = ${mcc}`;
				// Cells already cached: the unknown ones (seen before the download) get the position,
				// the others the updated one
				const updated = await this.#sql.begin(async tx => {
					await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
					return tx`
						UPDATE cells c SET lat = o.lat, lon = o.lon, accuracy = o.range, fetched_at = now()
						FROM opencellid_cells o
						WHERE c.mcc = ${mcc} AND o.mcc = c.mcc AND o.mnc = c.mnc AND o.area = c.area AND o.cell_id = c.cell_id
							AND (c.lat IS NULL OR c.lat <> o.lat OR c.lon <> o.lon OR c.accuracy IS DISTINCT FROM o.range)`;
				});
				this.#log.info({ mcc, cells, updated: updated.count }, "OpenCelliD cells imported");
				total += cells;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await this.#sql`UPDATE opencellid_imports SET error = ${message.slice(0, 300)} WHERE mcc = ${mcc}`;
				// The platform log has no personal data: the countries where the trackers have been
				// stay out of it (they are in opencellid_imports)
				this.#log.warn({ mcc: configured.includes(mcc) ? mcc : undefined, reason: message }, "OpenCelliD cells not imported");
			}
		}

		// Countries no longer wanted (not seen for OPENCELLID_AUTO_DAYS, removed from OPENCELLID_MCC)
		const dropped = await this.#sql<{ mcc: number }[]>`
			DELETE FROM opencellid_imports WHERE NOT (mcc = ANY(${countries}::smallint[])) RETURNING mcc`;
		if (dropped.length > 0) {
			await this.#sql.begin(async tx => {
				// The cells of a large country: about 1.5 million rows
				await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
				await tx`DELETE FROM opencellid_cells WHERE mcc = ANY(${dropped.map(row => row.mcc)}::smallint[])`;
			});
			this.#log.info({ mcc: dropped.map(row => row.mcc) }, "OpenCelliD countries no longer used deleted");
		}
		// The old copy stays on disk next to the new one (twice the size): the table is rewritten
		// compact, about a second for a large country (more on a slow disk), lookups wait
		// meanwhile. Not in a transaction: on a connection of its own, with the lock_timeout of
		// the session (a long read keeps it out, instead of the lookups queueing behind it)
		if (total > 0 || dropped.length > 0) {
			await withLongStatements(this.#sql, MAINTENANCE_TIMEOUT_MS, connection => connection`VACUUM FULL opencellid_cells`)
				.catch((error: unknown) => this.#log.warn({ err: error }, "OpenCelliD table not compacted"));
		}
		return total;
	}

	/**
	 * Countries where the trackers have been in the last OPENCELLID_AUTO_DAYS days, the most
	 * recent first: those seen since the last refresh are saved first
	 */
	async #seenCountries (now: number): Promise<number[]> {
		if (this.#seen.size > 0) {
			const seen = [...this.#seen];
			this.#seen.clear();
			await this.#sql`
				INSERT INTO opencellid_countries (mcc, seen_at) SELECT unnest(${seen}::smallint[]), ${new Date(now)}
				ON CONFLICT (mcc) DO UPDATE SET seen_at = GREATEST(opencellid_countries.seen_at, excluded.seen_at)`;
		}
		const since = new Date(now - this.#openCellId.autoDays * DAY_MS);
		await this.#sql`DELETE FROM opencellid_countries WHERE seen_at < ${since}`;
		if (this.#openCellId.autoDays === 0) return [];
		const rows = await this.#sql<{ mcc: number }[]>`SELECT mcc FROM opencellid_countries ORDER BY seen_at DESC`;
		return rows.map(row => row.mcc);
	}

	/** One country: the CSV (gzip) of OpenCelliD replaces its previous copy in a transaction */
	async #import (mcc: string): Promise<number> {
		const url = new URL(this.#openCellId.url);
		url.search = new URLSearchParams({ token: this.#openCellId.token, type: "mcc", file: `${mcc}.csv.gz` }).toString();
		const response = await fetch(url, { headers: { "user-agent": "car-tracking-backend" }, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
		if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
		const body = Readable.fromWeb(response.body as ReadableStream);
		// Errors (wrong token, daily limit) come as a short text instead of the file
		let bytes = 0;
		const guard = new Transform({
			transform (chunk: Buffer, _encoding, callback) {
				if (bytes === 0 && (chunk[0] !== 0x1f || chunk[1] !== 0x8b)) {
					callback(new Error(`Not a gzip file: ${chunk.subarray(0, 80).toString("utf8").replace(/\s+/g, " ").trim()}`));
					return;
				}
				bytes += chunk.length;
				if (bytes > MAX_DOWNLOAD_BYTES) callback(new Error("File too big"));
				else callback(null, chunk);
			}
		});
		return this.#sql.begin(async tx => {
			// The COPY lasts as long as the download (statement_timeout counts it); while it runs
			// the session isn't idle in the transaction
			await allowLongStatements(tx, IMPORT_TIMEOUT_MS);
			// radio,mcc,net,area,cell,unit,lon,lat,range,samples,changeable,created,updated,averageSignal
			await tx`
				CREATE TEMP TABLE opencellid_csv (radio text, mcc text, net text, area text, cell text, unit text, lon text, lat text,
					range text, samples text, changeable text, created text, updated text, signal text) ON COMMIT DROP`;
			const copy = await tx`COPY opencellid_csv FROM STDIN WITH (FORMAT csv)`.writable();
			await pipeline(body, guard, zlib.createGunzip(), copy);
			await tx`DELETE FROM opencellid_cells WHERE mcc = ${Number(mcc)}`;
			// Only the rows of the country with valid numbers (no header); the same cell on more
			// radios: the one seen more times
			const inserted = await tx`
				INSERT INTO opencellid_cells (mcc, mnc, area, cell_id, lat, lon, range, samples)
				SELECT DISTINCT ON (net::int, area::bigint, cell::bigint) mcc::int, net::int, area::bigint, cell::bigint,
					lat::float, lon::float, LEAST(range::bigint, 2000000000), LEAST(samples::bigint, 2000000000)
				FROM opencellid_csv
				WHERE mcc = ${mcc} AND net ~ '^\\d{1,3}$' AND area ~ '^\\d{1,9}$' AND cell ~ '^\\d{1,15}$'
					AND lat ~ '^-?\\d+(\\.\\d+)?$' AND lon ~ '^-?\\d+(\\.\\d+)?$' AND range ~ '^\\d{1,12}$' AND samples ~ '^\\d{1,12}$'
					AND lat::float BETWEEN -90 AND 90 AND lon::float BETWEEN -180 AND 180
				ORDER BY net::int, area::bigint, cell::bigint, samples::bigint DESC`;
			if (inserted.count === 0) throw new Error("No cells in the file");
			return inserted.count;
		});
	}

	async #lookup (cell: Cell): Promise<void> {
		const [cached] = await this.#sql<{ lat: number | null; fetched_at: Date }[]>`
			SELECT lat, fetched_at FROM cells WHERE mcc = ${cell.mcc} AND mnc = ${cell.mnc} AND area = ${cell.area} AND cell_id = ${cell.id}`;
		if (cached && cached.lat !== null) return;

		// The copy of OpenCelliD, also for a cell the API didn't know
		const [local] = await this.#sql<{ lat: number; lon: number; range: number }[]>`
			SELECT lat, lon, range FROM opencellid_cells WHERE mcc = ${cell.mcc} AND mnc = ${cell.mnc} AND area = ${cell.area} AND cell_id = ${cell.id}`;
		if (local) return this.#store(cell, local.lat, local.lon, local.range);
		if (cached && Date.now() - cached.fetched_at.getTime() < RETRY_UNKNOWN_DAYS * 86400e3) return;
		if (!this.#url) return this.#store(cell, null, null, null);

		const response = await fetch(this.#url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				considerIp: false,
				cellTowers: [{
					// LTE cell ids have 28 bits, GSM ones 16
					radioType: cell.id > 0xffff ? "lte" : "gsm",
					mobileCountryCode: cell.mcc,
					mobileNetworkCode: cell.mnc,
					locationAreaCode: cell.area,
					cellId: cell.id
				}]
			}),
			signal: AbortSignal.timeout(10e3)
		});

		if (response.ok) {
			const body = await readJson(response, 64 * 1024) as { location?: { lat: number; lng: number }; accuracy?: number };
			if (body.location) return this.#store(cell, body.location.lat, body.location.lng, Math.round(body.accuracy ?? 0));
		} else if (response.status !== 404) {
			throw new Error(`HTTP ${response.status}`);
		}
		return this.#store(cell, null, null, null);
	}

	async #store (cell: Cell, lat: number | null, lon: number | null, accuracy: number | null): Promise<void> {
		await this.#sql`
			INSERT INTO cells (mcc, mnc, area, cell_id, lat, lon, accuracy, fetched_at)
			VALUES (${cell.mcc}, ${cell.mnc}, ${cell.area}, ${cell.id}, ${lat}, ${lon}, ${accuracy}, now())
			ON CONFLICT (mcc, mnc, area, cell_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon,
				accuracy = excluded.accuracy, fetched_at = now()`;
	}
}
