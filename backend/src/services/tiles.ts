import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { Throttle } from "./throttle.ts";
import { readBody } from "./download.ts";

// Cache of the map tiles on the server: the app (and the pages of the public links) ask the
// backend, which downloads each tile from MAP_TILE_URL once and keeps it as long as the
// provider allows (Cache-Control / Expires, as the OpenStreetMap tile policy asks), then
// asks again. With the provider unreachable the old tile is still served. The file of a
// tile has as modification time its expiry; above the size limit the tiles that expire
// first go. Downloads from the provider are capped per minute for the whole server (no
// bulk downloading, as the policy asks) and per day for each client; above the caps the old
// tile or nothing. The tiles already cached never count.

export interface Tile {
	data: Buffer;
	type: string;
	/** Seconds the app may keep it */
	maxAge: number;
}

/** Without caching headers of the provider */
const DEFAULT_MAX_AGE = 7 * 86400;
const MIN_MAX_AGE = 3600;
const MAX_MAX_AGE = 365 * 86400;
/** Kept by the app (and its browser): a day, the server asks the provider */
const CLIENT_MAX_AGE = 86400;
/** Biggest tile accepted from the provider */
const MAX_TILE_BYTES = 1024 * 1024;

export const MAX_ZOOM = 19;
/** Tiles downloaded from the provider for one client address a day (a map with an empty cache asks 50-100 a view) */
export const CLIENT_DOWNLOADS_PER_DAY = 5000;

/** null: not an image (an error page sent as a tile) */
function typeOf (data: Buffer): string | null {
	if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
	if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
	if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
	return null;
}

/** Seconds of validity from the headers of the provider */
export function maxAgeOf (headers: Headers, now = Date.now()): number {
	const control = headers.get("cache-control") ?? "";
	const match = /(?:^|,)\s*max-age=(\d+)/i.exec(control);
	let seconds = DEFAULT_MAX_AGE;
	if (/no-store|no-cache/i.test(control)) seconds = MIN_MAX_AGE;
	else if (match) seconds = Number(match[1]);
	else if (headers.get("expires")) {
		const expires = Date.parse(headers.get("expires")!);
		if (!Number.isNaN(expires)) seconds = Math.round((expires - now) / 1000);
	}
	return Math.min(MAX_MAX_AGE, Math.max(MIN_MAX_AGE, seconds));
}

export class TileCache {
	readonly #dir: string;
	readonly #upstream: string;
	readonly #maxBytes: number;
	readonly #headers: Record<string, string>;
	readonly #log: FastifyBaseLogger;
	readonly #inflight = new Map<string, Promise<Tile | null>>();
	/** Bytes in the cache, counted at the first write */
	#size: number | null = null;
	/** The count, once for all the writes that wait for it (a cold cache gets many at once) */
	#measuring: Promise<number> | null = null;
	#pruning: Promise<void> | null = null;
	readonly #perMinute: number;
	/** Times of the downloads of the last minute */
	readonly #downloads: number[] = [];
	#limitedAt = 0;
	/** Downloads of each client in the day: above the budget no more until the day ends */
	readonly #clients: Throttle;
	#sweptAt = Date.now();

	constructor (dir: string, upstream: string, maxMb: number, publicUrl: string, log: FastifyBaseLogger, downloadsPerMinute = Infinity,
		clientDownloadsPerDay = CLIENT_DOWNLOADS_PER_DAY) {
		this.#dir = dir;
		this.#upstream = upstream;
		this.#maxBytes = maxMb * 1024 * 1024;
		this.#perMinute = downloadsPerMinute;
		this.#clients = new Throttle(clientDownloadsPerDay, 86400e3, 3600e3);
		// The tile policy asks for an identifying User-Agent
		this.#headers = { "user-agent": `car-tracking-backend (+${publicUrl})`, referer: `${publicUrl}/` };
		this.#log = log;
	}

	/**
	 * The tile, null when the provider has none and none is cached. Without `download` only
	 * the cached tiles (also expired ones): the provider is not asked. With the key of a client
	 * (addressKey) a download counts in its budget of the day.
	 */
	async get (z: number, x: number, y: number, download: boolean | string = true): Promise<Tile | null> {
		const key = `${z}/${x}/${y}`;
		const file = path.join(this.#dir, String(z), String(x), String(y));
		const stat = await fs.stat(file).catch(() => null);
		const now = Date.now();
		if (stat && stat.mtimeMs > now) {
			const data = await fs.readFile(file);
			const type = typeOf(data);
			// Not an image: stored before they were checked, downloaded again
			if (type) return { data, type, maxAge: Math.min(CLIENT_MAX_AGE, Math.round((stat.mtimeMs - now) / 1000)) };
		}
		let pending = this.#inflight.get(key);
		if (!pending && download !== false && this.#allowDownload(now, download)) {
			pending = this.#download(z, x, y, file).finally(() => this.#inflight.delete(key));
			this.#inflight.set(key, pending);
		}
		const tile = pending ? await pending : null;
		if (tile || !stat) return tile;
		// Provider unreachable: the expired tile is better than none
		const data = await fs.readFile(file);
		const type = typeOf(data);
		return type ? { data, type, maxAge: MIN_MAX_AGE } : null;
	}

	/** Below the downloads per minute of the server and, for a client, its downloads of the day */
	#allowDownload (now: number, client: true | string): boolean {
		while (this.#downloads.length > 0 && now - this.#downloads[0]! >= 60e3) this.#downloads.shift();
		if (this.#downloads.length >= this.#perMinute) {
			// Once a minute in the log: many users, or someone scanning the map
			if (now - this.#limitedAt >= 60e3) {
				this.#log.warn({ perMinute: this.#perMinute }, "Tile downloads from the provider limited");
				this.#limitedAt = now;
			}
			return false;
		}
		if (client !== true) {
			if (now - this.#sweptAt >= 3600e3) {
				this.#clients.sweep(now);
				this.#sweptAt = now;
			}
			const before = this.#clients.isBanned(client, now);
			if (!this.#clients.hit(client, now)) {
				// Once per client and day: someone downloading the map through a session or a link
				if (!before) this.#log.warn({}, "Tile downloads of a client limited for the day");
				return false;
			}
		}
		this.#downloads.push(now);
		return true;
	}

	/** The client used its downloads of the day */
	limited (client: string, now = Date.now()): boolean {
		return this.#clients.isBanned(client, now);
	}

	/** Waits for the cleanup started by the last write (tests) */
	async settled (): Promise<void> {
		await this.#pruning;
	}

	async #download (z: number, x: number, y: number, file: string): Promise<Tile | null> {
		const url = this.#upstream
			.replace("{s}", "abc"[(x + y) % 3]!)
			.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
		let response: Response;
		try {
			// A redirect could lead to any address, also of the internal network
			response = await fetch(url, { headers: this.#headers, redirect: "error", signal: AbortSignal.timeout(15e3) });
		} catch (error) {
			this.#log.warn({ err: error }, "Tile provider unreachable");
			return null;
		}
		if (!response.ok) {
			if (response.status !== 404) this.#log.warn({ status: response.status }, "Tile provider error");
			return null;
		}
		let data: Buffer;
		try {
			data = await readBody(response, MAX_TILE_BYTES);
		} catch (error) {
			// Cut halfway, or too big for a tile
			this.#log.warn({ err: error }, "Tile not downloaded");
			return null;
		}
		const type = typeOf(data);
		if (!type) {
			this.#log.warn({ bytes: data.length }, "Tile provider answered without an image");
			return null;
		}
		const maxAge = maxAgeOf(response.headers);
		await this.#store(file, data, maxAge);
		return { data, type, maxAge: Math.min(CLIENT_MAX_AGE, maxAge) };
	}

	async #store (file: string, data: Buffer, maxAge: number): Promise<void> {
		try {
			const previous = await fs.stat(file).then(stat => stat.size, () => 0);
			await fs.mkdir(path.dirname(file), { recursive: true });
			const temporary = `${file}.${process.pid}.tmp`;
			await fs.writeFile(temporary, data);
			const expiry = new Date(Date.now() + maxAge * 1000);
			await fs.utimes(temporary, new Date(), expiry);
			await fs.rename(temporary, file);
			if (this.#size === null) {
				const measured = await (this.#measuring ??= this.#measure());
				this.#size ??= measured;
			}
			this.#size += data.length - previous;
			if (this.#size > this.#maxBytes && !this.#pruning) {
				this.#pruning = this.#prune().finally(() => this.#pruning = null);
			}
		} catch (error) {
			// Disk full or read-only: the tile is served anyway
			this.#log.warn({ err: error }, "Tile not cached");
		}
	}

	async #files (): Promise<{ file: string; size: number; expiry: number }[]> {
		const files: { file: string; size: number; expiry: number }[] = [];
		const entries = await fs.readdir(this.#dir, { recursive: true, withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const file = path.join(entry.parentPath, entry.name);
			const stat = await fs.stat(file).catch(() => null);
			if (stat) files.push({ file, size: stat.size, expiry: stat.mtimeMs });
		}
		return files;
	}

	async #measure (): Promise<number> {
		return (await this.#files()).reduce((sum, item) => sum + item.size, 0);
	}

	/** Down to 90% of the limit, the tiles that expire first go first */
	async #prune (): Promise<void> {
		const files = (await this.#files()).sort((a, b) => a.expiry - b.expiry);
		let size = files.reduce((sum, item) => sum + item.size, 0);
		const target = this.#maxBytes * 0.9;
		for (const item of files) {
			if (size <= target) break;
			await fs.rm(item.file, { force: true });
			size -= item.size;
		}
		this.#size = size;
	}
}
