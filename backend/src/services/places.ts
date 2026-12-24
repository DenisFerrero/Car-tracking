import type { FastifyBaseLogger } from "fastify";
import type { Sql } from "../db.ts";
import type { Locale } from "../i18n.ts";
import { readJson } from "./download.ts";

// Addresses of the positions: reverse geocoding of Photon (OpenStreetMap), the optional one of
// homelab-edge shared by the services (docs/server/install.md) or another instance at GEOCODING_URL.
// Empty: no addresses, the app shows the map and the CSV the coordinates. Positions of the cars
// go only to that instance, never to a public service by default.
//
// Each point rounded to 1e-4 degrees (about 10 m) is asked once per language and kept in the
// database (places); nothing found is asked again after a day. Requests a few at a time; whoever
// waits waits at most its budget, the rest is resolved in the background for the next time.

const TIMEOUT_MS = 5000;
const CONCURRENCY = 4;
const RETRY_EMPTY_MS = 86400e3;
/** After an answer that came too late, the alarms take only the known addresses for this long */
const SLOW_MS = 60e3;
/** Requests waiting at most: beyond, the points stay without an address for now */
const MAX_WAITING = 1000;

/** Properties of a feature of Photon (GeoJSON) */
interface PhotonPlace {
	name?: string;
	street?: string;
	housenumber?: string;
	city?: string;
	locality?: string;
	district?: string;
	county?: string;
	state?: string;
}

/** "Via Roma 12, Torino"; a place without a street: its name and town; else the town */
export function placeLabel (place: PhotonPlace): string | null {
	const town = place.city ?? place.locality ?? place.district ?? place.county;
	const first = place.street ? [place.street, place.housenumber].filter(Boolean).join(" ") : place.name;
	const label = [first, town !== first ? town : undefined].filter(Boolean).join(", ");
	return label || place.state || null;
}

const key = (lat: number, lon: number) => ({ lat: Math.round(lat * 1e4), lon: Math.round(lon * 1e4) });

export class Places {
	readonly #sql: Sql;
	readonly #log: FastifyBaseLogger;
	readonly #url: string;
	/** Requests to Photon in progress, by point and language: one per point */
	readonly #pending = new Map<string, Promise<string | null>>();
	/** Languages the instance doesn't have (asked without the language) */
	readonly #withoutLanguage = new Set<Locale>();
	#running = 0;
	#slowUntil = 0;
	readonly #queue: (() => void)[] = [];

	constructor (sql: Sql, log: FastifyBaseLogger, url: string) {
		this.#sql = sql;
		this.#log = log;
		this.#url = url.replace(/\/$/, "");
	}

	get enabled (): boolean {
		return this.#url !== "";
	}

	/** The address of a point, null when unknown (or disabled); waits at most budgetMs */
	async address (lat: number, lon: number, locale: Locale, budgetMs = TIMEOUT_MS): Promise<string | null> {
		return (await this.addresses([{ lat, lon }], locale, budgetMs))[0] ?? null;
	}

	/**
	 * The address for an alarm: an instance that doesn't answer holds up one of them for budgetMs,
	 * then for a while only the known addresses are used
	 */
	async quickAddress (lat: number, lon: number, locale: Locale, budgetMs: number): Promise<string | null> {
		if (Date.now() < this.#slowUntil) return this.address(lat, lon, locale, 0);
		const start = Date.now();
		const label = (await this.addresses([{ lat, lon }], locale, budgetMs, true))[0] ?? null;
		if (label === null && Date.now() - start >= budgetMs) this.#slowUntil = Date.now() + SLOW_MS;
		return label;
	}

	/**
	 * Addresses of several points, in order; the ones not ready within budgetMs are null. urgent (an
	 * alarm): ahead of the requests waiting, a month of trips opened by someone must not take its place
	 */
	async addresses (points: { lat: number; lon: number }[], locale: Locale, budgetMs = TIMEOUT_MS, urgent = false): Promise<(string | null)[]> {
		if (!this.enabled || points.length === 0) return points.map(() => null);
		const keys = points.map(point => key(point.lat, point.lon));
		const cached = await this.#sql<{ lat_e4: number; lon_e4: number; label: string | null; resolved_at: Date }[]>`
			SELECT p.lat_e4, p.lon_e4, p.label, p.resolved_at FROM places p
			JOIN unnest(${keys.map(item => item.lat)}::int[], ${keys.map(item => item.lon)}::int[]) AS k (lat, lon)
				ON p.lat_e4 = k.lat AND p.lon_e4 = k.lon
			WHERE p.locale = ${locale}`;
		const known = new Map(cached
			.filter(row => row.label !== null || Date.now() - row.resolved_at.getTime() < RETRY_EMPTY_MS)
			.map(row => [`${row.lat_e4}/${row.lon_e4}`, row.label]));
		const results = new Map<string, Promise<string | null>>();
		for (const item of keys) {
			const id = `${item.lat}/${item.lon}`;
			if (known.has(id) || results.has(id)) continue;
			results.set(id, this.#resolve(item.lat, item.lon, locale, urgent));
		}
		const late = Symbol("late");
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<typeof late>(resolve => {
			timer = setTimeout(() => resolve(late), budgetMs);
		});
		const done = new Map<string, string | null>();
		await Promise.all([...results].map(async ([id, promise]) => {
			const value = await Promise.race([promise, deadline]);
			if (value !== late) done.set(id, value);
		}));
		clearTimeout(timer);
		return keys.map(item => {
			const id = `${item.lat}/${item.lon}`;
			return known.has(id) ? known.get(id)! : done.get(id) ?? null;
		});
	}

	/** One point asked to Photon and stored, a few requests at a time; failures give null (not stored) */
	#resolve (latE4: number, lonE4: number, locale: Locale, urgent: boolean): Promise<string | null> {
		const id = `${latE4}/${lonE4}/${locale}`;
		const pending = this.#pending.get(id);
		// Maybe still waiting in the queue: an urgent one asks by itself
		if (pending && !urgent) return pending;
		if (!urgent && this.#queue.length >= MAX_WAITING) return Promise.resolve(null);
		const promise = this.#slot(urgent, async () => {
			try {
				const ask = (lang: boolean) => fetch(`${this.#url}/reverse?lat=${latE4 / 1e4}&lon=${lonE4 / 1e4}${lang ? `&lang=${locale}` : ""}&limit=1`,
					{ redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
				// A Photon imported without this language refuses it (400): the local names
				let response = await ask(!this.#withoutLanguage.has(locale));
				if (response.status === 400 && !this.#withoutLanguage.has(locale)) {
					this.#withoutLanguage.add(locale);
					response = await ask(false);
				}
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const body = await readJson(response, 1024 * 1024) as { features?: { properties?: PhotonPlace }[] };
				const label = placeLabel(body.features?.[0]?.properties ?? {});
				await this.#sql`
					INSERT INTO places (lat_e4, lon_e4, locale, label) VALUES (${latE4}, ${lonE4}, ${locale}, ${label})
					ON CONFLICT (lat_e4, lon_e4, locale) DO UPDATE SET label = excluded.label, resolved_at = now()`;
				return label;
			} catch (error) {
				this.#log.warn({ reason: error instanceof Error ? error.message : String(error) }, "Address not found");
				return null;
			}
		}).finally(() => {
			if (this.#pending.get(id) === promise) this.#pending.delete(id);
		});
		this.#pending.set(id, promise);
		return promise;
	}

	async #slot<T> (urgent: boolean, work: () => Promise<T>): Promise<T> {
		if (!urgent && this.#running >= CONCURRENCY) await new Promise<void>(resolve => this.#queue.push(resolve));
		this.#running++;
		try {
			return await work();
		} finally {
			this.#running--;
			// Urgent ones go beyond CONCURRENCY: the queue waits until there is room again
			if (this.#running < CONCURRENCY) this.#queue.shift()?.();
		}
	}

	/** Addresses are places visited: kept as long as the positions of the phones, then asked again */
	async purge (keepDays: number): Promise<void> {
		await this.#sql`DELETE FROM places WHERE resolved_at < now() - ${`${keepDays} days`}::interval`;
	}
}
