import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import pino from "pino";
import type { FastifyBaseLogger } from "fastify";
import { Throttle } from "../services/throttle.ts";
import { TileCache, maxAgeOf } from "../services/tiles.ts";
import { Harness, PUBLIC_URL, SKIP } from "../test/harness.ts";

// Tiles through the cache of the server: the provider is a local server

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(100, 2)]);
const WEBP = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP", "latin1"), Buffer.alloc(50, 3)]);

interface Upstream {
	base: string;
	requests: { url: string; agent: string | undefined }[];
	reply: (url: string) => { status?: number; body?: Buffer; headers?: Record<string, string> } | "drop";
	close: () => void;
}

async function upstream (): Promise<Upstream> {
	const state: Upstream = { base: "", requests: [], reply: () => ({ body: PNG }), close: () => {} };
	const server = http.createServer((request, response) => {
		state.requests.push({ url: request.url!, agent: request.headers["user-agent"] });
		const reply = state.reply(request.url!);
		if (reply === "drop") {
			request.socket.destroy();
			return;
		}
		response.writeHead(reply.status ?? 200, { "content-type": "image/png", ...reply.headers });
		response.end(reply.body ?? Buffer.alloc(0));
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	state.close = () => server.close();
	return state;
}

const silent = pino({ level: "silent" }) as FastifyBaseLogger;

describe("map tiles", () => {
	test("validity from the headers of the provider", () => {
		const now = Date.parse("2026-12-01T00:00:00Z");
		assert.equal(maxAgeOf(new Headers({ "cache-control": "public, max-age=86400" })), 86400);
		assert.equal(maxAgeOf(new Headers({ "cache-control": "no-cache" })), 3600);
		assert.equal(maxAgeOf(new Headers({ "cache-control": "max-age=5" })), 3600);
		assert.equal(maxAgeOf(new Headers({ "cache-control": "max-age=999999999" })), 365 * 86400);
		assert.equal(maxAgeOf(new Headers({ expires: "Wed, 02 Dec 2026 00:00:00 GMT" }), now), 86400);
		assert.equal(maxAgeOf(new Headers({ expires: "never" }), now), 7 * 86400);
		assert.equal(maxAgeOf(new Headers()), 7 * 86400);
	});

	test("cache: types, the least lasting tiles go above the limit, failures", async () => {
		const provider = await upstream();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-tiles-"));
		try {
			provider.reply = url => url.startsWith("/1/") ? { body: JPEG, headers: { "cache-control": "max-age=7200" } }
				: url.startsWith("/2/") ? { body: WEBP } : { body: PNG };
			// Limit of about 600 bytes
			const cache = new TileCache(dir, `${provider.base}/{z}/{x}/{y}.png?s={s}`, 600 / 1024 / 1024, "https://cars.example.com", silent);
			assert.equal((await cache.get(1, 0, 0))!.type, "image/jpeg");
			assert.equal((await cache.get(1, 0, 0))!.maxAge <= 7200, true);
			assert.equal((await cache.get(2, 1, 1))!.type, "image/webp");
			assert.equal((await cache.get(3, 1, 2))!.type, "image/png");
			assert.equal(provider.requests.length, 3);
			assert.match(provider.requests[0]!.url, /^\/1\/0\/0\.png\?s=a$/);
			assert.equal(provider.requests[0]!.agent, "car-tracking-backend (+https://cars.example.com)");
			// Both downloaded at once: one request
			provider.reply = () => ({ body: PNG });
			const [one, two] = await Promise.all([cache.get(4, 3, 3), cache.get(4, 3, 3)]);
			assert.deepEqual(one!.data, two!.data);
			assert.equal(provider.requests.filter(item => item.url.startsWith("/4/3/3")).length, 1);
			await cache.settled();
			// Above 600 bytes: the JPEG (2 hours) went first
			assert.equal(fs.existsSync(path.join(dir, "1", "0", "0")), false);
			assert.equal(fs.existsSync(path.join(dir, "4", "3", "3")), true);

			// Missing at the provider, broken provider, too big
			provider.reply = () => ({ status: 404 });
			assert.equal(await cache.get(5, 0, 0), null);
			provider.reply = () => ({ status: 500 });
			assert.equal(await cache.get(5, 0, 0), null);
			provider.reply = () => ({ body: Buffer.alloc(1024 * 1024 + 1) });
			assert.equal(await cache.get(5, 0, 0), null);
			provider.reply = () => "drop";
			assert.equal(await cache.get(5, 0, 0), null);
			// Expired, provider down: the old tile anyway
			const old = path.join(dir, "4", "3", "3");
			fs.utimesSync(old, new Date(), new Date(Date.now() - 1000));
			assert.deepEqual((await cache.get(4, 3, 3))!.data, PNG);

			// Not an image (an error page with status 200), a redirect to another host: the old tile
			provider.reply = () => ({ body: Buffer.from("<html>maintenance</html>") });
			assert.deepEqual((await cache.get(4, 3, 3))!.data, PNG);
			assert.equal(await cache.get(5, 1, 0), null);
			const asked = provider.requests.length;
			provider.reply = url => url.startsWith("/elsewhere") ? { body: PNG } : { status: 302, headers: { location: `${provider.base}/elsewhere` } };
			assert.equal(await cache.get(5, 1, 0), null);
			assert.equal(provider.requests.length, asked + 1);
			// Stored before the check: downloaded again, never served
			provider.reply = () => ({ body: PNG });
			fs.writeFileSync(old, "<html>");
			fs.utimesSync(old, new Date(), new Date(Date.now() + 3600e3));
			assert.deepEqual((await cache.get(4, 3, 3))!.data, PNG);
			fs.writeFileSync(old, "<html>");
			provider.reply = () => ({ status: 500 });
			assert.equal(await cache.get(4, 3, 3), null);

			// Not writable: served without the cache
			const file = path.join(dir, "blocked");
			fs.writeFileSync(file, "x");
			provider.reply = () => ({ body: PNG });
			const blocked = new TileCache(file, `${provider.base}/{z}/{x}/{y}.png`, 10, "https://cars.example.com", silent);
			assert.deepEqual((await blocked.get(0, 0, 0))!.data, PNG);
		} finally {
			provider.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cache: only cached tiles without download, downloads per minute of the server", async () => {
		const provider = await upstream();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-tiles-"));
		try {
			const warnings: string[] = [];
			const log = { ...silent, warn: (_: unknown, message: string) => warnings.push(message) } as unknown as FastifyBaseLogger;
			const cache = new TileCache(dir, `${provider.base}/{z}/{x}/{y}.png`, 10, "https://cars.example.com", log, 2);
			// Not cached, no download: the provider isn't asked
			assert.equal(await cache.get(1, 0, 0, false), null);
			assert.equal(provider.requests.length, 0);
			assert.deepEqual((await cache.get(1, 0, 0))!.data, PNG);
			assert.deepEqual((await cache.get(1, 0, 0, false))!.data, PNG);
			assert.ok(await cache.get(1, 1, 0));
			// Third download of the minute: refused, logged once
			assert.equal(await cache.get(1, 1, 1), null);
			assert.equal(await cache.get(1, 0, 1), null);
			assert.equal(provider.requests.length, 2);
			assert.deepEqual(warnings, ["Tile downloads from the provider limited"]);
			// Expired and above the limit: the old tile
			fs.utimesSync(path.join(dir, "1", "0", "0"), new Date(), new Date(Date.now() - 1000));
			assert.deepEqual((await cache.get(1, 0, 0))!.data, PNG);
			assert.equal(provider.requests.length, 2);
		} finally {
			provider.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cache: downloads of a client limited for the day, cached tiles always served", async () => {
		const provider = await upstream();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-tiles-"));
		try {
			const warnings: string[] = [];
			const log = { ...silent, warn: (_: unknown, message: string) => warnings.push(message) } as unknown as FastifyBaseLogger;
			const cache = new TileCache(dir, `${provider.base}/{z}/{x}/{y}.png`, 10, "https://cars.example.com", log, Infinity, 2);
			assert.ok(await cache.get(1, 0, 0, "198.51.100.1"));
			assert.ok(await cache.get(1, 1, 0, "198.51.100.1"));
			assert.equal(cache.limited("198.51.100.1"), false);
			// Third download of the day: refused, logged once
			assert.equal(await cache.get(1, 1, 1, "198.51.100.1"), null);
			assert.equal(await cache.get(1, 0, 1, "198.51.100.1"), null);
			assert.equal(cache.limited("198.51.100.1"), true);
			assert.deepEqual(warnings, ["Tile downloads of a client limited for the day"]);
			assert.equal(provider.requests.length, 2);
			// Cached tiles still served to it, expired ones too; other clients go on downloading
			assert.ok(await cache.get(1, 0, 0, "198.51.100.1"));
			fs.utimesSync(path.join(dir, "1", "1", "0"), new Date(), new Date(Date.now() - 1000));
			assert.deepEqual((await cache.get(1, 1, 0, "198.51.100.1"))!.data, PNG);
			assert.ok(await cache.get(1, 1, 1, "2001:db8:1:2::/64"));
			assert.equal(provider.requests.length, 3);
			// The next day: downloads again (the old entries swept once an hour)
			const tomorrow = Date.now() + 86400e3 + 1000;
			const now = mock.method(Date, "now", () => tomorrow);
			try {
				assert.ok(await cache.get(1, 0, 1, "198.51.100.1"));
			} finally {
				now.mock.restore();
			}
		} finally {
			provider.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("cache: the size is measured once, also with many tiles downloaded at once", async () => {
		const provider = await upstream();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-tiles-"));
		fs.mkdirSync(path.join(dir, "9", "1"), { recursive: true });
		fs.writeFileSync(path.join(dir, "9", "1", "1"), PNG);
		const readdir = mock.method(fsPromises, "readdir");
		try {
			const cache = new TileCache(dir, `${provider.base}/{z}/{x}/{y}.png`, 10, "https://cars.example.com", silent);
			const tiles = await Promise.all(Array.from({ length: 20 }, (_, x) => cache.get(5, x, 0)));
			assert.ok(tiles.every(tile => tile !== null));
			await cache.get(5, 20, 0);
			assert.equal(readdir.mock.callCount(), 1);
		} finally {
			readdir.mock.restore();
			provider.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	describe("through the backend", { skip: SKIP }, () => {
		let h: Harness;
		let provider: Upstream;
		let dir: string;

		before(async () => {
			provider = await upstream();
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-tiles-"));
			h = await Harness.start({ MAP_TILE_URL: `${provider.base}/{z}/{x}/{y}.png`, MAP_TILE_CACHE_DIR: dir, MAP_TILE_RATE_LIMIT: "13" });
		});
		after(async () => {
			await h?.close();
			provider?.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});

		test("config, downloads only for a session or a public link, limits", async () => {
			const config = (await h.api("GET", "/api/config")).body;
			assert.equal(config.mapTileUrl, `${PUBLIC_URL}/api/tiles/{z}/{x}/{y}`);
			const anna = await h.onboard("tiles@example.com", "Anna");
			const tile = (path: string, token?: string) => fetch(`${h.base}/api/tiles/${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

			// Without login: not downloaded from the provider
			assert.equal((await tile("2/1/3")).status, 401);
			assert.equal(provider.requests.length, 0);
			// With a session: downloaded, then cached for everyone
			const own = await tile("2/1/3", anna.token);
			assert.equal(own.status, 200);
			assert.equal(own.headers.get("content-type"), "image/png");
			assert.match(own.headers.get("cache-control")!, /^public, max-age=\d+$/);
			assert.deepEqual(Buffer.from(await own.arrayBuffer()), PNG);
			assert.deepEqual(Buffer.from(await (await tile("2/1/3")).arrayBuffer()), PNG);
			assert.equal(provider.requests.length, 1);

			// A public link: its page downloads too, until it ends
			const device = await h.claim(anna, "356938035643811");
			const link = await h.api("POST", `/api/devices/${device}/links`, { token: anna.token, body: { hours: 1, label: "" } });
			assert.equal(link.status, 200, JSON.stringify(link.body));
			const token = String(link.body.url).split("/").at(-1)!;
			assert.equal((await tile(`3/1/1?link=${token}`)).status, 200);
			await h.sql`UPDATE live_links SET revoked_at = now()`;
			// Asked every time: a link ended now downloads nothing more
			assert.equal((await tile(`3/1/2?link=${token}`)).status, 401);
			assert.equal((await tile(`3/1/3?link=${"x".repeat(43)}`)).status, 401);
			assert.equal((await tile("3/1/3?link=short")).status, 400);
			assert.equal(provider.requests.length, 2);

			// A client above its downloads of the day: 429, the cached tiles still served
			const banned = mock.method(Throttle.prototype, "isBanned", () => true);
			const hit = mock.method(Throttle.prototype, "hit", () => false);
			try {
				assert.equal((await tile("4/1/1", anna.token)).status, 429);
				assert.equal((await tile("2/1/3", anna.token)).status, 200);
			} finally {
				banned.mock.restore();
				hit.mock.restore();
			}
			assert.equal(provider.requests.length, 2);

			assert.equal((await tile("2/4/0")).status, 404);
			assert.equal((await tile("20/0/0")).status, 400);
			provider.reply = () => ({ status: 404 });
			assert.equal((await tile("3/0/0", anna.token)).status, 404);
			// Own limit per address: 13 a minute here; the other routes still answer
			assert.equal((await tile("3/0/1", anna.token)).status, 404);
			assert.equal((await tile("3/0/2", anna.token)).status, 429);
			assert.equal((await h.api("GET", "/api/config")).status, 200);
		});
	});
});
