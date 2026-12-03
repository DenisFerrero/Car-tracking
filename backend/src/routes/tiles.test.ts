import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import pino from "pino";
import type { FastifyBaseLogger } from "fastify";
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

	describe("through the backend", { skip: SKIP }, () => {
		let h: Harness;
		let provider: Upstream;
		let dir: string;

		before(async () => {
			provider = await upstream();
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-tiles-"));
			h = await Harness.start({ MAP_TILE_URL: `${provider.base}/{z}/{x}/{y}.png`, MAP_TILE_CACHE_DIR: dir, MAP_TILE_RATE_LIMIT: "5" });
		});
		after(async () => {
			await h?.close();
			provider?.close();
			fs.rmSync(dir, { recursive: true, force: true });
		});

		test("config, tiles without login, limits", async () => {
			const config = (await h.api("GET", "/api/config")).body;
			assert.equal(config.mapTileUrl, `${PUBLIC_URL}/api/tiles/{z}/{x}/{y}`);
			const tile = await fetch(`${h.base}/api/tiles/2/1/3`);
			assert.equal(tile.status, 200);
			assert.equal(tile.headers.get("content-type"), "image/png");
			assert.match(tile.headers.get("cache-control")!, /^public, max-age=\d+$/);
			assert.deepEqual(Buffer.from(await tile.arrayBuffer()), PNG);
			assert.equal((await fetch(`${h.base}/api/tiles/2/4/0`)).status, 404);
			assert.equal((await fetch(`${h.base}/api/tiles/20/0/0`)).status, 400);
			provider.reply = () => ({ status: 404 });
			assert.equal((await fetch(`${h.base}/api/tiles/3/0/0`)).status, 404);
			// Own limit per address: 5 a minute here; the other routes still answer
			assert.equal((await fetch(`${h.base}/api/tiles/3/0/1`)).status, 404);
			assert.equal((await fetch(`${h.base}/api/tiles/3/0/2`)).status, 429);
			assert.equal((await h.api("GET", "/api/config")).status, 200);
		});
	});
});
