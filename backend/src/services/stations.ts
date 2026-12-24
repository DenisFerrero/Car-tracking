import type { FastifyBaseLogger } from "fastify";
import type { Sql } from "../db.ts";
import { readBody } from "./download.ts";

// Fuel stations of Italy and their prices: open data of the Ministry of Enterprises and Made in
// Italy (MIMIT, "Osservaprezzi carburanti"), two files extracted every morning:
//   anagrafica_impianti_attivi.csv  the stations: id, operator, brand, type, name, address,
//                                   town, province, latitude, longitude
//   prezzo_alle_8.csv               the prices in force at 8:00: id, fuel, price, self service
//                                   (1/0), time it was communicated (Italian time)
// The first line is "Estrazione del YYYY-MM-DD", the second the names of the columns, then the
// rows with "|" between the values. Replaced whole at each download (about 22,000 stations,
// 100,000 prices); only petrol, diesel and LPG, the fuels of the vehicles (the premium ones
// and the other fuels are left out).

export const STATION_FUELS = ["petrol", "diesel", "lpg"] as const;
export type StationFuel = typeof STATION_FUELS[number];

const FUELS: Record<string, StationFuel> = { Benzina: "petrol", Gasolio: "diesel", GPL: "lpg" };
// A new extraction every morning: a download when the last one is older than this
const STALE_MS = 20 * 3600e3;
const RETRY_MS = 6 * 3600e3;
// Outside these a value is not a price in €/l, nor a place in Italy
const MIN_PRICE = 0.3;
const MAX_PRICE = 5;
const ITALY = { minLat: 35, maxLat: 48, minLon: 6, maxLon: 19 };
// Rows per INSERT: 7 values each, well below the 65,535 parameters of a statement
const CHUNK = 5000;
// A file with less than this share of the stations or prices of before was cut short
const MIN_SHARE = 0.5;
// The files are a few MB
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export interface Station {
	id: number;
	name: string;
	brand: string;
	address: string;
	city: string;
	lat: number;
	lon: number;
}

export interface StationPrice {
	stationId: number;
	fuel: StationFuel;
	self: boolean;
	price: number;
	updatedAt: Date;
}

/** Lines of a file of the MIMIT: its extraction day and the rows after the names of the columns */
function rowsOf (csv: string): { extracted: string | null; rows: string[][] } {
	const lines = csv.split(/\r?\n/);
	const extracted = /(\d{4}-\d{2}-\d{2})/.exec(lines[0] ?? "")?.[1] ?? null;
	// Tabs inside the names (copied from spreadsheets) and characters the database refuses become spaces
	const rows = lines.slice(2).filter(line => line.trim() !== "").map(line => line.split("|").map(value => value.replace(/[\s\0]+/g, " ").trim()));
	return { extracted, rows };
}

/** Stations of the registry, those with a position in Italy */
export function parseStations (csv: string): { extracted: string | null; stations: Station[] } {
	const { extracted, rows } = rowsOf(csv);
	const stations = new Map<number, Station>();
	for (const row of rows) {
		if (row.length < 10) continue;
		const id = Number(row[0]);
		const lat = Number(row[8]), lon = Number(row[9]);
		if (!Number.isInteger(id) || id <= 0 || id > 2 ** 31 - 1 || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
		if (lat < ITALY.minLat || lat > ITALY.maxLat || lon < ITALY.minLon || lon > ITALY.maxLon) continue;
		// Told twice: the last row
		stations.set(id, { id, name: row[4]!, brand: row[2]!, address: row[5]!, city: row[6]!, lat, lon });
	}
	return { extracted, stations: [...stations.values()] };
}

// A formatter costs far more than its use, and a file has 100,000 times: one for all of them
const ROME = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", timeZoneName: "shortOffset" });

/** Offset of Rome at a moment (+1 or +2 hours); it changes only at the start of an hour */
function romeOffset (time: number, known: Map<number, number>): number {
	const hour = Math.floor(time / 3600e3);
	let offset = known.get(hour);
	if (offset === undefined) {
		const name = ROME.formatToParts(new Date(time)).find(part => part.type === "timeZoneName")!.value;
		offset = Number(/GMT([+-]\d+)/.exec(name)?.[1] ?? 0) * 3600e3;
		known.set(hour, offset);
	}
	return offset;
}

/** "18/12/2026 20:00:06", Italian time → the instant */
export function italianTime (text: string, offsets = new Map<number, number>()): Date | null {
	const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(text);
	if (!match) return null;
	const [, day, month, year, hour, minute, second] = match.map(Number) as number[];
	const asUtc = Date.UTC(year!, month! - 1, day!, hour!, minute!, second!);
	return new Date(asUtc - romeOffset(asUtc - romeOffset(asUtc, offsets), offsets));
}

/** Prices of the vehicle fuels, the last one communicated for each station, fuel and service */
export function parsePrices (csv: string): StationPrice[] {
	const latest = new Map<string, StationPrice>();
	const offsets = new Map<number, number>();
	for (const row of rowsOf(csv).rows) {
		if (row.length < 5) continue;
		const fuel = FUELS[row[1]!];
		const stationId = Number(row[0]);
		const price = Number(row[2]);
		if (!fuel || !Number.isInteger(stationId) || stationId <= 0 || !(price >= MIN_PRICE && price <= MAX_PRICE)) continue;
		const updatedAt = italianTime(row[4]!, offsets);
		if (!updatedAt) continue;
		const item = { stationId, fuel, self: row[3] === "1", price, updatedAt };
		const key = `${stationId}/${fuel}/${item.self}`;
		const before = latest.get(key);
		if (!before || before.updatedAt < updatedAt) latest.set(key, item);
	}
	return [...latest.values()];
}

export interface NearStation extends Station {
	distanceKm: number;
	/** Price per litre, self service and served (null: not sold that way) */
	self: number | null;
	served: number | null;
	updatedAt: Date | null;
}

// Haversine in SQL from the point ${lat}, ${lon} to the station s
const distanceSql = (sql: Sql, lat: number, lon: number) => sql`2 * 6371 * asin(sqrt(
	power(sin(radians(s.lat - ${lat}) / 2), 2) + cos(radians(${lat})) * cos(radians(s.lat)) * power(sin(radians(s.lon - ${lon}) / 2), 2)))`;

export class FuelStations {
	readonly #sql: Sql;
	readonly #log: FastifyBaseLogger;
	readonly #url: string;
	#lastAttempt = 0;

	constructor (sql: Sql, log: FastifyBaseLogger, url: string) {
		this.#sql = sql;
		this.#log = log;
		this.#url = url;
	}

	get enabled (): boolean {
		return this.#url !== "";
	}

	/** Downloads the stations when the last extraction is old (at most every 6 hours); returns the stations stored */
	async refreshIfStale (now = Date.now()): Promise<number> {
		if (!this.#url || now - this.#lastAttempt < RETRY_MS) return 0;
		const [state] = await this.#sql<{ updated_at: Date }[]>`SELECT updated_at FROM fuel_stations_state`;
		if (state && now - state.updated_at.getTime() < STALE_MS) return 0;
		this.#lastAttempt = now;
		try {
			return await this.refresh();
		} catch (error) {
			this.#log.warn({ err: error }, "Fuel stations not updated");
			return 0;
		}
	}

	async refresh (): Promise<number> {
		const download = async (name: string) => {
			const response = await fetch(new URL(name, this.#url), { signal: AbortSignal.timeout(60e3) });
			if (!response.ok) throw new Error(`Fuel stations ${name}: HTTP ${response.status}`);
			return new TextDecoder("utf-8").decode(await readBody(response, MAX_FILE_BYTES));
		};
		const { extracted, stations } = parseStations(await download("anagrafica_impianti_attivi.csv"));
		const known = new Set(stations.map(station => station.id));
		const prices = parsePrices(await download("prezzo_alle_8.csv")).filter(price => known.has(price.stationId));
		// A file cut short or in a new format: the stations of before stay
		if (stations.length === 0 || prices.length === 0 || extracted === null) throw new Error("Unknown format of the fuel stations");
		const [before] = await this.#sql<{ stations: number; prices: number }[]>`
			SELECT (SELECT count(*)::int FROM fuel_stations) AS stations, (SELECT count(*)::int FROM fuel_station_prices) AS prices`;
		if (stations.length < before!.stations * MIN_SHARE || prices.length < before!.prices * MIN_SHARE) {
			throw new Error(`Fuel stations cut short: ${stations.length} instead of ${before!.stations}, prices ${prices.length} instead of ${before!.prices}`);
		}
		await this.#sql.begin(async tx => {
			await tx`DELETE FROM fuel_station_prices`;
			await tx`DELETE FROM fuel_stations`;
			for (let i = 0; i < stations.length; i += CHUNK) await tx`INSERT INTO fuel_stations ${tx(stations.slice(i, i + CHUNK))}`;
			const rows = prices.map(price => ({ station_id: price.stationId, fuel: price.fuel, self: price.self, price: price.price, updated_at: price.updatedAt }));
			for (let i = 0; i < rows.length; i += CHUNK) await tx`INSERT INTO fuel_station_prices ${tx(rows.slice(i, i + CHUNK))}`;
			await tx`
				INSERT INTO fuel_stations_state (id, extracted, updated_at) VALUES (true, ${extracted}, now())
				ON CONFLICT (id) DO UPDATE SET extracted = excluded.extracted, updated_at = excluded.updated_at`;
		});
		this.#log.info({ stations: stations.length, prices: prices.length, extracted }, "Fuel stations updated");
		return stations.length;
	}

	/** Day of the extraction stored (YYYY-MM-DD), null before the first download */
	async extracted (): Promise<string | null> {
		const [state] = await this.#sql<{ extracted: string }[]>`SELECT to_char(extracted, 'YYYY-MM-DD') AS extracted FROM fuel_stations_state`;
		return state?.extracted ?? null;
	}

	/** Stations selling a fuel within radiusKm of a point, the nearest first */
	async near (lat: number, lon: number, fuel: StationFuel, radiusKm: number, limit: number): Promise<NearStation[]> {
		const sql = this.#sql;
		// A box around the point first (the index), then the real distance
		const dLat = radiusKm / 111, dLon = radiusKm / (111 * Math.max(Math.cos(lat * Math.PI / 180), 0.01));
		return await sql<NearStation[]>`
			SELECT s.id, s.name, s.brand, s.address, s.city, s.lat, s.lon,
				round(${distanceSql(sql, lat, lon)}::numeric, 2)::float AS "distanceKm",
				max(p.price) FILTER (WHERE p.self) AS self, max(p.price) FILTER (WHERE NOT p.self) AS served,
				max(p.updated_at) AS "updatedAt"
			FROM fuel_stations s JOIN fuel_station_prices p ON p.station_id = s.id AND p.fuel = ${fuel}
			WHERE s.lat BETWEEN ${lat - dLat} AND ${lat + dLat} AND s.lon BETWEEN ${lon - dLon} AND ${lon + dLon}
				AND ${distanceSql(sql, lat, lon)} <= ${radiusKm}
			GROUP BY s.id ORDER BY "distanceKm", s.id LIMIT ${limit}`;
	}
}
