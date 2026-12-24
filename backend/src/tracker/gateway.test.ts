import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import { compressTree } from "../../scripts/compress-web.ts";
import { DIRECTION_UPLINK, buildNonce, seal } from "../crypto/device.ts";
import { connect } from "../db.ts";
import type { Sql } from "../db.ts";
import { COMMAND, EVENT, RESULT, STATUS, TYPE, VERSION, encodeCommandResult, encodeHello, encodeTelemetry } from "../protocol/protocol.ts";
import type { Point } from "../protocol/protocol.ts";
import { DATABASE_URL, Harness, SKIP, Tracker, point, sleep, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";
import { mergeSeconds, validCell } from "./gateway.ts";

const IMEI = "860000000000037";

interface Recorded {
	url: string;
	body: string;
	headers: http.IncomingHttpHeaders;
}

/** Local HTTP server answering with `handler`, recording the requests */
async function mockServer (handler: (request: Recorded) => { status: number; body?: unknown }) {
	const requests: Recorded[] = [];
	const server = http.createServer((request, response) => {
		let body = "";
		request.on("data", chunk => { body += chunk; });
		request.on("end", () => {
			const recorded = { url: request.url ?? "", body, headers: request.headers };
			requests.push(recorded);
			const answer = handler(recorded);
			response.writeHead(answer.status, { "content-type": "application/json" });
			response.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
		});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise(resolve => server.close(resolve)) };
}

/** Request with the path sent as written (fetch normalizes it) */
function rawRequest (base: string, method: string, target: string, token?: string): Promise<{ status: number; body: string }> {
	const { hostname, port } = new URL(base);
	return new Promise((resolve, reject) => {
		const request = http.request({ hostname, port, method, path: target, headers: token ? { authorization: `Bearer ${token}` } : {} }, response => {
			let body = "";
			response.on("data", chunk => { body += chunk; });
			response.on("end", () => resolve({ status: response.statusCode!, body }));
		});
		request.on("error", reject);
		request.end();
	});
}

describe("trackers, analysis, web app", { skip: SKIP }, () => {
	let h: Harness;
	let user: User;
	let deviceId: number;
	let cells: Awaited<ReturnType<typeof mockServer>>;
	let web: string;

	before(async () => {
		cells = await mockServer(request => {
			const cell = JSON.parse(request.body).cellTowers[0];
			if (cell.cellId === 123456789) return { status: 200, body: { location: { lat: 45.46, lng: 9.19 }, accuracy: 812.4 } };
			if (cell.cellId === 500) return { status: 404 };
			return { status: 500 };
		});
		web = fs.mkdtempSync(path.join(os.tmpdir(), "ct-web-"));
		fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>Car Tracking</title>");
		fs.writeFileSync(path.join(web, "main.dart.js"), "console.log('car tracking');\n".repeat(200));
		fs.writeFileSync(path.join(web, "tiny.js"), "1");
		assert.equal(compressTree(web), 1);

		// Confirmations of the telemetry while driving after 200 ms instead of a minute
		h = await Harness.start({
			CELL_GEOLOCATION_URL: `${cells.url}/geolocate`,
			WEB_ROOT: web
		}, true, { ackIntervalMs: 200 });
		user = await h.onboard("driver@example.com", "Driver");
		deviceId = await h.claim(user, IMEI);
	});
	after(async () => {
		await h?.close();
		await cells?.close();
		if (web) fs.rmSync(web, { recursive: true, force: true });
	});

	test("authentication: the first frame must be a valid HELLO", async () => {
		const key = h.server.ctx.secrets.deviceKey(IMEI);
		const info = { manufacturer: "SIMCOM", model: "A7670E", revision: "1", firmware: "3.0.0" };
		const firstFrames: (Buffer | string)[] = [
			encodeHello(Buffer.alloc(32), IMEI, 1, 0, info),  // wrong key
			encodeHello(key, "860000000000045", 1, 0, info),  // key of another IMEI
			encodeCommandResult(key, deviceId, 1, 0, 1, RESULT.OK),  // not a HELLO
			Buffer.from("garbage"),
			Buffer.alloc(2000, 0x21),  // too big
			"text"
		];
		for (const data of firstFrames) {
			const tracker = await Tracker.connect(h, IMEI);
			tracker.raw(data);
			await waitFor(() => tracker.closed !== null);
			assert.equal(tracker.closed, typeof data === "string" ? 1003 : 4001);
		}

		// No HELLO in time, silent after the HELLO: closed
		const quick = await Harness.start({}, false, { helloMs: 100, idleMs: 300 });
		try {
			const mute = await Tracker.connect(quick, IMEI);
			await waitFor(() => mute.closed === 4001);
			// Another IMEI: the next test expects the first registration of IMEI
			const idle = await Tracker.connect(quick, "860000000000052");
			await idle.hello();
			// Pings keep it open
			for (let i = 0; i < 4; i++) {
				idle.socket.ping();
				await sleep(150);
			}
			assert.equal(idle.closed, null);
			await waitFor(() => idle.closed !== null);
		} finally {
			await quick.close();
		}
	});

	test("HELLO, telemetry, replay, realtime and commands", async () => {
		const live = await h.live(user.token);
		live.send({ type: "watch", deviceId });
		// The live command saved before the HELLO: created meanwhile, it could also be sent by
		// its own flush (a harmless duplicate, the tracker applies a counter once)
		await waitFor(async () => (await h.sql`SELECT 1 FROM commands WHERE device_id = ${deviceId}`).length > 0);
		const tracker = await Tracker.connect(h, IMEI);
		assert.equal(await tracker.hello(), deviceId);
		await waitFor(() => live.of("registered").length === 1);

		// Drive: 30 points, 10 s apart, a tilt alarm, cells (with a fix only the country, then
		// two stale points), a stale point with only the cell
		const start = Date.now() - 400e3;
		const points = Array.from({ length: 30 }, (_, i) => point(new Date(start + i * 10e3), 45.4642 + i * 0.0008, 9.19 + i * 0.0006, {
			speed: 40 + i,
			satellites: 5 + (i % 8),
			signal: -70 - i,
			events: i === 5 ? EVENT.TILT : 0,
			cell: i === 0 ? { mcc: 222, mnc: 1, area: 16001, id: 123456789 } : i === 1 ? { mcc: 222, mnc: 1, area: 16001, id: 500 } : i === 2 ? { mcc: 222, mnc: 1, area: 1, id: 7 } : null,
			stale: i === 1 || i === 2,
			status: i === 29 ? STATUS.ENGINE_OFF : STATUS.MOVING
		}));
		points.push(point(new Date(start + 305e3), 0, 0, { stale: true, cell: { mcc: 222, mnc: 1, area: 16001, id: 123456789 } }));
		// Invalid: in the future, outside the coordinates, 0,0 without cell
		points.push(point(new Date(Date.now() + 86400e3), 45, 9), point(new Date(start + 306e3), 95, 9), point(new Date(start + 307e3), 0, 0));
		for (let i = 0; i < points.length; i += 6) tracker.send(points.slice(i, i + 6));
		await waitFor(async () => (await h.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM positions`)[0]!.n === 31);
		await waitFor(() => live.of("position").length === 31);
		await waitFor(() => live.of("notification").length === 1);
		assert.equal(live.of("notification")[0]!.notification.kind, "tilt");
		// Cells: known, unknown (cached as such), service error (not cached)
		await waitFor(async () => (await h.sql`SELECT 1 FROM cells`).length === 2);
		const [cell] = await h.sql<{ lat: number; accuracy: number }[]>`SELECT lat, accuracy FROM cells WHERE cell_id = 123456789`;
		assert.equal(cell!.accuracy, 812);
		const cellRequests = cells.requests.length;
		tracker.send([point(new Date(start + 308e3), 45.47, 9.2, { cell: { mcc: 222, mnc: 1, area: 16001, id: 123456789 } })]);
		await waitFor(async () => (await h.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM positions`)[0]!.n === 32);
		await sleep(100);
		assert.equal(cells.requests.length, cellRequests);

		// Every frame confirmed, also the one with invalid points only
		await waitFor(() => tracker.confirmed() === tracker.counter - 1);

		// Points sent again (a confirmation lost): nothing stored twice, confirmed again, the
		// connection stays open
		const again = tracker.send(points.slice(0, 6));
		await waitFor(() => tracker.confirmed() === again);
		assert.equal((await h.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM positions`)[0]!.n, 32);
		assert.equal(tracker.closed, null);

		// The open map asked for live tracking: delivered right after the ACK
		await waitFor(() => tracker.commands().length === 1);
		const frame = tracker.commands()[0]!;
		assert.equal(frame.commands[0]!.id, COMMAND.LIVE);
		assert.ok(frame.commands[0]!.seconds! > 590 && frame.commands[0]!.seconds! <= 600);
		tracker.result(frame.counter);
		await waitFor(async () => (await h.sql`SELECT result FROM commands WHERE counter = ${frame.counter}`)[0]?.result === 0);
		await waitFor(() => live.of("command").length > 0);
		const detail = await h.api("GET", `/api/devices/${deviceId}`, { token: user.token });
		assert.ok(detail.body.liveUntil > Date.now() / 1000);
		assert.equal(detail.body.connected, true);

		// Commands while connected: sent immediately, the anti-theft pause too
		await h.api("POST", `/api/devices/${deviceId}/commands`, { token: user.token, body: { type: "antitheft", seconds: 3600 } });
		await waitFor(() => tracker.commands().length === 2);
		const pause = tracker.commands()[1]!;
		assert.deepEqual(pause.commands.map(command => command.id), [COMMAND.ANTITHEFT]);
		tracker.result(pause.counter, RESULT.EXPIRED);
		await waitFor(async () => (await h.sql`SELECT result FROM commands WHERE counter = ${pause.counter}`)[0]?.result === RESULT.EXPIRED);
		// Result for an unknown counter: ignored
		tracker.result(12345);
		await sleep(100);

		// A new connection replaces the old one
		const second = await Tracker.connect(h, IMEI);
		await second.hello();
		await waitFor(() => tracker.closed === 4000);
		assert.equal(h.server.gateway.connectedTrackers, 1);
		await second.close();
		await waitFor(async () => !(await h.api("GET", `/api/devices/${deviceId}`, { token: user.token })).body.connected);
		live.close();

		// Malformed or forged frames are dropped, other frame types end the connection
		const rogue = await Tracker.connect(h, IMEI);
		await rogue.hello();
		rogue.raw(Buffer.from("garbage"));
		rogue.raw(Buffer.alloc(40, 0x25));
		rogue.raw(Buffer.alloc(1500, 0x22));
		rogue.raw(encodeCommandResult(Buffer.alloc(32), rogue.deviceId, 1, 0, 1, RESULT.OK));
		await sleep(200);
		assert.equal(rogue.closed, null);
		rogue.sendHello();
		await waitFor(() => rogue.closed === 1008);
		assert.equal((await h.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM positions`)[0]!.n, 32);
	});

	test("history and analysis of the owner", async () => {
		const range = `from=${new Date(Date.now() - 3600e3).toISOString()}&to=${new Date(Date.now() + 60e3).toISOString()}`;
		const positions = await h.api("GET", `/api/devices/${deviceId}/positions?${range}`, { token: user.token });
		assert.equal(positions.body.positions.length, 32);
		assert.equal(positions.body.truncated, false);
		assert.equal(positions.body.positions[0].cell_id, 123456789);
		// The stale point with only the cell: the position estimated from it
		const stale = positions.body.positions.find((item: { stale: boolean; lat: number | null }) => item.stale && item.lat === null);
		assert.equal(stale.cell_lat, 45.46);

		const stats = await h.api("GET", `/api/devices/${deviceId}/stats?${range}`, { token: user.token });
		assert.equal(stats.body.bucket, "2 minutes");
		assert.equal(stats.body.series.reduce((sum: number, row: { points: number }) => sum + row.points, 0), 32);
		assert.ok(stats.body.series.reduce((sum: number, row: { meters: number }) => sum + row.meters, 0) > 2500);

		const trips = await h.api("GET", `/api/devices/${deviceId}/trips?${range}`, { token: user.token });
		assert.ok(trips.body.trips.length >= 1);
		assert.ok(trips.body.totals.distanceKm > 2.5, String(trips.body.totals.distanceKm));

		const distribution = await h.api("GET", `/api/devices/${deviceId}/distribution?${range}`, { token: user.token });
		assert.equal(distribution.body.quality.total, 32);
		assert.ok(distribution.body.signal.length > 1);

		const coverage = await h.api("GET", `/api/devices/${deviceId}/coverage?${range}`, { token: user.token });
		assert.ok(coverage.body.cells.length > 10);

		const traffic = await h.api("GET", `/api/devices/${deviceId}/traffic?${range}`, { token: user.token });
		assert.equal(traffic.body.budgetBytes, 200 * 1024 * 1024);
		assert.ok(traffic.body.daily[0].uplink > 0 && traffic.body.daily[0].downlink > 0);

		// Long periods use larger buckets
		const week = `from=${new Date(Date.now() - 30 * 86400e3).toISOString()}&to=${new Date().toISOString()}`;
		assert.equal((await h.api("GET", `/api/devices/${deviceId}/stats?${week}`, { token: user.token })).status, 200);

		const notifications = await h.api("GET", "/api/notifications", { token: user.token });
		assert.equal(notifications.body.notifications[0].kind, "tilt");
		assert.equal(notifications.body.notifications[0].data.device, "Panda");
	});

	test("public endpoints, headers, web app files", async () => {
		const config = await h.api("GET", "/api/config");
		assert.equal(config.body.simBudgetMb, 200);
		assert.equal(config.body.cellGeolocation, true);
		const health = await h.api("GET", "/healthz");
		assert.equal(health.status, 200);
		assert.deepEqual(health.body, { ok: true, database: true });
		// Database failing or not answering: unhealthy
		const ctx = h.server.ctx as { sql: unknown };
		const sql = ctx.sql;
		try {
			ctx.sql = () => Promise.reject(new Error("connection refused"));
			const failing = await h.api("GET", "/healthz");
			assert.equal(failing.status, 503);
			assert.deepEqual(failing.body, { ok: false, database: false });
			ctx.sql = () => new Promise(() => {});
			assert.equal((await h.api("GET", "/healthz")).status, 503);
		} finally {
			ctx.sql = sql;
		}
		assert.ok(health.headers.get("content-security-policy"));
		assert.equal(health.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
		assert.equal(health.headers.get("x-content-type-options"), "nosniff");

		// Unauthenticated API calls never reach the handlers
		for (const route of ["/api/devices", "/api/account", "/api/admin/users", "/api/notifications"]) {
			const response = await h.api("GET", route);
			assert.equal(response.status, 401, route);
		}
		assert.equal((await h.api("GET", "/api/nothing", { token: user.token })).status, 404);
		// Malformed and oversized bodies
		const malformed = await fetch(`${h.base}/api/auth/oidc/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
		assert.equal(malformed.status, 400);
		const huge = await fetch(`${h.base}/api/auth/oidc/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "x".repeat(70000) }) });
		assert.equal(huge.status, 413);
		const poisoned = await fetch(`${h.base}/api/auth/oidc/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"__proto__":{"admin":true}}' });
		assert.equal(poisoned.status, 400);

		// Web app: precompressed copy when accepted, plain otherwise, SPA fallback
		const brotli = await fetch(`${h.base}/main.dart.js`, { headers: { "accept-encoding": "br" } });
		assert.equal(brotli.headers.get("content-encoding"), "br");
		assert.equal(brotli.headers.get("cache-control"), "no-cache");
		assert.match(await brotli.text(), /car tracking/);
		const plain = await new Promise<{ encoding: string | undefined; body: Buffer }>((resolve, reject) => {
			http.get(`${h.base}/main.dart.js`, { headers: { "accept-encoding": "identity" } }, response => {
				const chunks: Buffer[] = [];
				response.on("data", chunk => chunks.push(chunk));
				response.on("end", () => resolve({ encoding: response.headers["content-encoding"], body: Buffer.concat(chunks) }));
			}).on("error", reject);
		});
		assert.equal(plain.encoding, undefined);
		assert.equal(plain.body.toString(), zlib.gunzipSync(fs.readFileSync(path.join(web, "main.dart.js.gz"))).toString());
		const index = await h.api("GET", "/");
		assert.match(index.body, /Car Tracking/);
		const deepLink = await h.api("GET", "/device/1");
		assert.match(deepLink.body, /Car Tracking/);
	});

	test("encoded paths reach neither the API without a session nor the administration without the role", async () => {
		const admin = await h.onboard("root@example.com", "Root", true);
		// The router decodes the path before matching: the session and the role follow the
		// route it finds, whatever the spelling; the others have no route (404)
		const spellings = ["/%61pi/admin/users", "/api/%61dmin/users", "/%61%70%69/%61%64%6d%69%6e/users", "/%61pi/%41dmin/users",
			"/API/admin/users", "/Api/Admin/users", "/api/ADMIN/users", "//api/admin/users", "/api//admin/users", "/api/./admin/users",
			"/./api/admin/users", "/api/admin/./users", "/api/x/../admin/users", "/%2561pi/admin/users", "/api%2Fadmin/users",
			"/api/admin%2Fusers", "/%2Fapi/admin/users", "/api/admin/users/", "/api/admin/users?x=1", "/api/admin/users;x"];
		for (const target of spellings) {
			for (const method of ["GET", "HEAD"]) {
				const anonymous = await rawRequest(h.base, method, target);
				assert.ok([401, 403, 404].includes(anonymous.status), `${method} ${target} without session: ${anonymous.status} ${anonymous.body}`);
				const member = await rawRequest(h.base, method, target, user.token);
				assert.ok([403, 404].includes(member.status), `${method} ${target} without the role: ${member.status} ${member.body}`);
			}
		}
		assert.equal((await rawRequest(h.base, "GET", "/%61pi/admin/users")).status, 401);
		assert.equal((await rawRequest(h.base, "GET", "/api/%61dmin/users", user.token)).status, 403);
		assert.equal((await rawRequest(h.base, "HEAD", "/api/%61dmin/users", user.token)).status, 403);
		assert.equal((await rawRequest(h.base, "GET", "/%61pi/%61dmin/users", admin.token)).status, 200);
		// The administration declared elsewhere (firmware, releases) and the rest of the API
		assert.equal((await rawRequest(h.base, "GET", "/api/%61dmin/firmware", user.token)).status, 403);
		assert.equal((await rawRequest(h.base, "POST", "/api/%61dmin/releases/check", user.token)).status, 403);
		assert.equal((await rawRequest(h.base, "DELETE", `/%61pi/admin/users/${admin.id}`)).status, 401);
		assert.equal((await rawRequest(h.base, "GET", "/%61pi/devices")).status, 401);
		assert.equal((await rawRequest(h.base, "GET", "/%61pi/account")).status, 401);
		// A path of the API without a route: a JSON 404, not the web app
		for (const target of ["/API/devices", "/%61pi/nothing", "/%2561pi/devices"]) {
			const missing = await rawRequest(h.base, "GET", target);
			assert.equal(missing.status, 404, target);
			assert.match(missing.body, /not_found/, target);
		}
		// Realtime channel: no session, no socket
		for (const target of ["/%61pi/live", "/api/%6Cive"]) {
			const socket = new WebSocket(h.base.replace("http", "ws") + target);
			await assert.rejects(new Promise((resolve, reject) => {
				socket.once("open", resolve);
				socket.once("error", reject);
			}), /401/, target);
		}
		// A refused upgrade (401, 429) also closes the connection on the server side
		for (const target of ["/api/live", "/%61pi/live"]) {
			const { hostname, port } = new URL(h.base);
			const socket = net.connect(Number(port), hostname);
			let answer = "";
			socket.on("data", chunk => { answer += chunk; });
			const ended = new Promise(resolve => socket.once("close", resolve));
			socket.write([`GET ${target} HTTP/1.1`, "Host: localhost", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
				"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"));
			await Promise.race([ended, sleep(2000).then(() => { throw new Error(`${target}: connection left open`); })]);
			assert.match(answer, /^HTTP\/1\.1 401/, target);
		}
	});

	test("rate limits per client address", async () => {
		const strict = await Harness.start({ RATE_LIMIT: "5", AUTH_RATE_LIMIT: "2", WEB_ROOT: web }, false);
		try {
			// The files of the web app do not count: a reload asks many of them
			for (let i = 0; i < 8; i++) assert.equal((await strict.api("GET", i % 2 ? "/main.dart.js" : "/devices")).status, 200);
			for (let i = 0; i < 2; i++) await strict.api("POST", "/api/auth/oidc/exchange", { body: { code: "x", verifier: "y", client: "app" } });
			const limited = await strict.api("POST", "/api/auth/oidc/exchange", { body: { code: "x", verifier: "y", client: "app" } });
			assert.equal(limited.status, 429);
			assert.equal(limited.body.error, "rate_limited");
			let last = 0;
			for (let i = 0; i < 6; i++) last = (await strict.api("GET", "/api/devices", { token: "random-token-random-token" })).status;
			assert.equal(last, 429);
			// Any spelling of the API counts, with a route or without; the web app files still don't
			for (const [method, target] of [["GET", "/%61pi/devices"], ["GET", "/api/%61dmin/users"], ["GET", "/%61pi/config"], ["GET", "/API/devices"],
				["GET", "//api/devices"], ["POST", "/API/devices"], ["POST", "/nothing"], ["GET", "/%61pi/tiles/1/2/3"]] as const) {
				assert.equal((await rawRequest(strict.base, method, target)).status, 429, `${method} ${target}`);
			}
			assert.equal((await strict.api("GET", "/main.dart.js")).status, 200);
		} finally {
			await strict.close();
		}
	});

	test("places: connections without HELLO have their own, the trackers theirs; big messages end the connection", async () => {
		const small = await Harness.start({}, false, { maxClients: 1, maxPending: 2, maxPendingPerAddress: 10 });
		try {
			// Two sockets waiting for their HELLO fill the places of the pending ones
			const idle = [await Tracker.connect(small, "860000000000060"), await Tracker.connect(small, "860000000000060")];
			const third = await Tracker.connect(small, IMEI);
			await waitFor(() => third.closed === 1008);
			await idle[0]!.close();
			// A tracker authenticates while the other socket still waits: it doesn't take its place
			const tracker = await Tracker.connect(small, IMEI);
			await tracker.hello();
			// The only place of the trackers is taken: another tracker comes back later (no failure)
			const other = await Tracker.connect(small, "860000000000078");
			other.sendHello();
			await waitFor(() => other.closed === 1013);
			// The same tracker connecting again replaces its own connection
			const again = await Tracker.connect(small, IMEI);
			await again.hello();
			await waitFor(() => tracker.closed === 4000);
			// A message far above the size of a frame ends the connection
			again.raw(Buffer.alloc(3000, 0x21));
			await waitFor(() => again.closed === 1003);
			await idle[1]!.close();
		} finally {
			await small.close();
		}

		// Per address (IPv6: per /64)
		const strict = await Harness.start({}, false, { maxPendingPerAddress: 1 });
		try {
			const idle = await Tracker.connect(strict, IMEI);
			const second = await Tracker.connect(strict, IMEI);
			await waitFor(() => second.closed === 1008);
			await idle.close();
			const tracker = await Tracker.connect(strict, IMEI);
			await tracker.hello();
			await tracker.close();
		} finally {
			await strict.close();
		}
	});

	test("trackers banned after repeated failures", async () => {
		for (let i = 0; i < 6; i++) {
			const forged = await Tracker.connect(h, IMEI, Buffer.alloc(32));
			forged.sendHello();
			await waitFor(() => forged.closed !== null);
		}
		// Banned (5 failures in the first test): even the right key is refused at once
		const tracker = await Tracker.connect(h, IMEI);
		await waitFor(() => tracker.closed === 1008);
	});
});

describe("frames received before the end of the connection", { skip: SKIP }, () => {
	let h: Harness;
	let db: Sql;
	let deviceId: number;
	/** The last test closes the server */
	let stopped = false;

	before(async () => {
		h = await Harness.start({}, true, { drainMs: 3000, ackIntervalMs: 500 });
		db = connect(DATABASE_URL!);
		const user = await h.onboard("late@example.com", "Late");
		deviceId = await h.claim(user, IMEI);
	});
	after(async () => {
		if (!stopped) await h?.close();
		await db?.end();
	});

	/**
	 * Holds the inserts into traffic, the first write of every frame: the next frames wait in
	 * the queue of the gateway until the returned function releases them
	 */
	async function holdFrames (): Promise<() => Promise<void>> {
		const sql = connect(DATABASE_URL!);
		let release!: () => void;
		const released = new Promise<void>(resolve => { release = resolve; });
		let locked!: () => void;
		const holding = new Promise<void>(resolve => { locked = resolve; });
		const done = sql.begin(async tx => {
			await tx`LOCK TABLE traffic IN ACCESS EXCLUSIVE MODE`;
			locked();
			await released;
		}).finally(() => sql.end());
		await holding;
		return async () => {
			release();
			await done;
		};
	}

	const saved = async (from: number) =>
		(await db<{ n: number }[]>`
			SELECT count(*)::int AS n FROM positions WHERE device_id = ${deviceId} AND time >= ${new Date(from)} AND time < ${new Date(from + 600e3)}`)[0]!.n;

	/** Frames of 5 points 10 s apart, starting `hoursAgo` hours ago */
	function drive (tracker: Tracker, hoursAgo: number, frames: number): number {
		// Whole seconds, like the times of the protocol
		const start = Math.floor(Date.now() / 1000 - hoursAgo * 3600) * 1000;
		for (let f = 0; f < frames; f++) {
			tracker.send(Array.from({ length: 5 }, (_, i) => point(new Date(start + (f * 5 + i) * 10e3), 45.46 + f * 0.001, 9.19 + i * 0.001)));
		}
		return start;
	}

	test("engine off: the last batch is saved although the tracker closes right after it", async () => {
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const release = await holdFrames();
		const start = drive(tracker, 2, 6);
		// Like the firmware: the spool is empty, a normal close 100 ms later
		await sleep(100);
		tracker.socket.close(1000);
		await waitFor(() => tracker.closed === 1000).finally(release);
		await waitFor(async () => (await saved(start)) === 30);
		await sleep(200);
		assert.equal(await saved(start), 30);
	});

	test("closed for a text message or a flood: the frames queued until then are saved", async () => {
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		let release = await holdFrames();
		const start = drive(tracker, 3, 4);
		tracker.raw("text");
		await waitFor(() => tracker.closed === 1003).finally(release);
		await waitFor(async () => (await saved(start)) === 20);

		// A client ignoring the backpressure: closed at the limit, what came before is saved
		// (here a limit below the pause, as when one read holds more frames than the limit)
		const strict = await Harness.start({}, false, { maxQueued: 8 });
		const flood = await Tracker.connect(strict, IMEI);
		await flood.hello();
		release = await holdFrames();
		const floodStart = drive(flood, 4, 3);
		const garbage = Buffer.from("garbage");
		for (let i = 0; i < 20; i++) flood.raw(garbage);
		try {
			await waitFor(() => flood.closed === 1003).finally(release);
			await waitFor(async () => (await saved(floodStart)) === 15);
		} finally {
			await strict.close();
		}
	});

	test("telemetry confirmed only after the database write, one confirmation for the frames queued", async () => {
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const release = await holdFrames();
		const first = tracker.counter;
		const start = drive(tracker, 7, 12);
		await sleep(300);
		// Nothing saved yet: nothing confirmed
		assert.equal(tracker.acks().length, 0);
		await release();
		// 12 frames queued: one TELEMETRY_ACK after 8 frames, the last 4 (driving) after ackIntervalMs
		await waitFor(() => tracker.confirmed() === first + 7);
		const eighth = Date.now();
		await waitFor(() => tracker.confirmed() === first + 11);
		assert.ok(Date.now() - eighth >= 300, String(Date.now() - eighth));
		assert.equal(await saved(start), 60);
		const acks = tracker.acks();
		assert.deepEqual(acks.map(ack => ack.telemetry), [first + 7, first + 11]);
		// With the server time
		for (const ack of acks) assert.ok(Math.abs(ack.timestamp - Date.now() / 1000) < 10);
		// Counted in the traffic of the SIM (written right after the send)
		await waitFor(async () => (await db<{ n: number }[]>`
			SELECT count(*)::int AS n FROM traffic WHERE device_id = ${deviceId} AND frame_type = ${TYPE.TELEMETRY_ACK} AND NOT uplink`)[0]!.n >= acks.length);

		// The same points again on a new connection, as after a lost confirmation: confirmed, not
		// stored twice, no failure counted (the address isn't banned)
		await tracker.close();
		for (let i = 0; i < 12; i++) {
			const again = await Tracker.connect(h, IMEI);
			await again.hello();
			const counter = again.send(Array.from({ length: 5 }, (_, p) => point(new Date(start + p * 10e3), 45.46, 9.19 + p * 0.001)));
			await waitFor(() => again.confirmed() === counter);
			// Byte for byte the same frame: the same answer
			again.raw(encodeTelemetry(again.key, again.deviceId, counter, Array.from({ length: 5 },
				(_, p) => point(new Date(start + p * 10e3), 45.46, 9.19 + p * 0.001))));
			await waitFor(() => again.acks().length === 2);
			assert.equal(again.closed, null);
			await again.close();
		}
		assert.equal(await saved(start), 60);
	});

	test("confirmed right away: the first frame, parking, heartbeat and alarm points", async () => {
		const patient = await Harness.start({}, false, { ackIntervalMs: 60e3 });
		try {
			const tracker = await Tracker.connect(patient, IMEI);
			await tracker.hello();
			const start = Math.floor(Date.now() / 1000 - 9 * 3600) * 1000;
			const first = tracker.send([point(new Date(start), 45.46, 9.19)]);
			await waitFor(() => tracker.confirmed() === first);
			// Driving: the tracker keeps the points in RAM, no confirmation for a minute
			tracker.send([point(new Date(start + 10e3), 45.47, 9.19)]);
			await sleep(300);
			assert.equal(tracker.acks().length, 1);
			// Each of these ends a drive or a wake up: confirmed with the frames before it
			let expected = 2;
			for (const status of [STATUS.ENGINE_OFF, STATUS.HEARTBEAT, STATUS.ALARM]) {
				const counter = tracker.send([point(new Date(start + expected * 10e3), 45.48, 9.19, { status })]);
				await waitFor(() => tracker.confirmed() === counter);
				assert.equal(tracker.acks().length, expected++);
			}
			await tracker.close();
		} finally {
			await patient.close();
		}
	});

	test("a frame with a format the server doesn't know is confirmed and discarded", async () => {
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		// One point with an extension flag (0x40) that has no meaning yet
		const counter = tracker.counter++;
		const timestamp = Math.floor(Date.now() / 1000) - 60;
		const aad = Buffer.alloc(10);
		aad[0] = (VERSION << 4) | TYPE.TELEMETRY;
		aad[1] = tracker.deviceId;
		aad.writeUInt32LE(counter, 2);
		aad.writeUInt32LE(timestamp, 6);
		const { ciphertext, tag } = seal(tracker.key, buildNonce(counter, timestamp, DIRECTION_UPLINK), aad, Buffer.from([0x80, 0, 0, 0, 0x40]));
		tracker.raw(Buffer.concat([aad, ciphertext, tag]));
		await waitFor(() => tracker.confirmed() === counter);
		assert.equal(tracker.closed, null);
		await tracker.close();
	});

	test("a frame not saved stops the confirmations: the tracker sends its points again", async () => {
		// Database failing: closed with 1011, the frame and the following ones never confirmed
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const ctx = h.server.ctx as { sql: unknown };
		const sql = ctx.sql;
		let start: number;
		try {
			ctx.sql = () => Promise.reject(new Error("connection refused"));
			start = drive(tracker, 8, 2);
			await waitFor(() => tracker.closed === 1011);
		} finally {
			ctx.sql = sql;
		}
		assert.equal(tracker.acks().length, 0);
		assert.equal(await saved(start), 0);

		// The next connection: saved and confirmed
		const retry = await Tracker.connect(h, IMEI);
		await retry.hello();
		const first = retry.counter;
		drive(retry, 8, 2);
		await waitFor(() => retry.confirmed() === first + 1);
		assert.equal(await saved(start), 10);

		// A forged TELEMETRY frame (other key) can't be confirmed either: the connection ends
		retry.raw(encodeTelemetry(Buffer.alloc(32), retry.deviceId, retry.counter++, [point(new Date(), 45, 9)]));
		await waitFor(() => retry.closed === 1011);
		assert.equal(retry.confirmed(), first + 1);

		// The confirmation fails (database): not sent, a later one covers the frame
		const late = await Tracker.connect(h, IMEI);
		await late.hello();
		const commands = h.server.ctx.commands as unknown as Record<string, unknown>;
		commands.buildTelemetryAck = () => Promise.reject(new Error("connection refused"));
		let counter: number;
		try {
			counter = late.send([point(new Date(start + 600e3), 45.5, 9.2)]);
			await waitFor(async () => (await db`SELECT 1 FROM positions WHERE device_id = ${deviceId} AND time = ${new Date(start + 600e3)}`).length === 1);
			await sleep(100);
			assert.equal(late.acks().length, 0);
		} finally {
			delete commands.buildTelemetryAck;
		}
		const next = late.send([point(new Date(start + 610e3), 45.5, 9.2)]);
		await waitFor(() => late.confirmed() === next);
		assert.ok(next > counter);
		await late.close();
	});

	test("a siren or the engine off in the second of another point: added to it and told once", async () => {
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const start = Math.floor(Date.now() / 1000 - 1000) * 1000;
		const at = (seconds: number) => new Date(start + seconds * 1000);
		const told = async (from: Date) => (await db<{ kind: string }[]>`
			SELECT kind FROM notifications WHERE device_id = ${deviceId} AND (data ->> 'time')::timestamptz >= ${from} ORDER BY id`).map(row => row.kind);
		const row = async (time: Date) => (await db<{ events: number; status: number }[]>`
			SELECT events, status FROM positions WHERE device_id = ${deviceId} AND time = ${time}`)[0]!;
		const send = async (...points: Point[]) => {
			const counter = tracker.send(points);
			await waitFor(() => tracker.confirmed() === counter);
		};
		const alarm = { status: STATUS.ALARM };

		// In two frames, the second one also sent again
		await send(point(at(0), 45.46, 9.19, { ...alarm, events: EVENT.TILT }));
		for (let i = 0; i < 3; i++) await send(point(at(0), 45.46, 9.19, { ...alarm, events: EVENT.CAR_ALARM }));
		assert.deepEqual(await told(at(0)), ["tilt", "car_alarm"]);
		assert.equal((await row(at(0))).events, EVENT.TILT | EVENT.CAR_ALARM);
		// In the same frame
		await send(point(at(5), 45.46, 9.19, { events: EVENT.HARSH }), point(at(5), 45.46, 9.19, { ...alarm, events: EVENT.CRASH }));
		assert.deepEqual(await told(at(5)), ["crash"]);
		assert.equal((await row(at(5))).events, EVENT.HARSH | EVENT.CRASH);
		// The engine off isn't lost with the last point of the trip; a moving one doesn't undo it
		await send(point(at(9), 45.46, 9.19, { ...alarm }), point(at(10), 45.46, 9.19));
		await send(point(at(10), 45.46, 9.19, { status: STATUS.ENGINE_OFF }));
		await send(point(at(10), 45.46, 9.19), point(at(11), 45.46, 9.19, alarm));
		assert.equal((await row(at(10))).status, STATUS.ENGINE_OFF);
		await tracker.close();

		// The place from the point that has one, the rest from the last
		const base = { device_id: 1, altitude: null, stale: false, lat: 45, lon: 9, events: 1, status: 0, speed: 10 };
		const [merged, ...others] = mergeSeconds([base, { ...base, stale: true, lat: 44, events: 2, status: 1, speed: 0 }].map(item => ({ ...item, time: at(20) })) as never);
		assert.equal(others.length, 0);
		assert.deepEqual([merged!.lat, merged!.stale, merged!.events, merged!.status, merged!.speed], [45, false, 3, 1, 0]);
	});

	test("an alarm saved before a stop of the server is told at the next start, or when it's sent again", async () => {
		const { alarms } = h.server.ctx;
		const kinds = async (time: Date) => (await db<{ kind: string }[]>`
			SELECT kind FROM notifications WHERE device_id = ${deviceId} AND data ->> 'time' = ${time.toISOString()} ORDER BY kind`).map(row => row.kind);
		const start = Math.floor(Date.now() / 1000 - 500) * 1000;
		const save = async (time: Date, events: number) => {
			await db`INSERT INTO positions (time, device_id, lat, lon, status, events) VALUES (${time}, ${deviceId}, 45.46, 9.19, 3, ${events})`;
			await db`INSERT INTO pending_events (device_id, time, events, lat, lon) VALUES (${deviceId}, ${time}, ${events}, 45.46, 9.19)`;
		};
		const first = new Date(start), second = new Date(start + 10e3);
		await save(first, EVENT.CRASH | EVENT.POWER_LOST);
		await alarms.resume();
		assert.deepEqual(await kinds(first), ["crash", "power_lost"]);

		await save(second, EVENT.CAR_ALARM);
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const counter = tracker.send([point(second, 45.46, 9.19, { status: STATUS.ALARM, events: EVENT.CAR_ALARM })]);
		await waitFor(() => tracker.confirmed() === counter);
		assert.deepEqual(await kinds(second), ["car_alarm"]);
		await tracker.close();

		// Failing for a day: given up, with the error in the log
		const third = new Date(start + 20e3);
		await save(third, EVENT.CRASH);
		await db`UPDATE pending_events SET created_at = now() - interval '25 hours', attempts = 100 WHERE time = ${third}`;
		const notifier = h.server.ctx.notifier as unknown as Record<string, unknown>;
		notifier.notifyCrash = () => Promise.reject(new Error("connection refused"));
		try {
			await alarms.resume();
		} finally {
			delete notifier.notifyCrash;
		}
		assert.equal((await db`SELECT 1 FROM pending_events WHERE device_id = ${deviceId}`).length, 0);
	});

	test("a value the database refuses costs that value or that point, never the queue of the tracker", async () => {
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const start = Math.floor(Date.now() / 1000 - 1800) * 1000;
		const cell = (area: number, mcc = 222) => ({ mcc, mnc: 10, area, id: 1234 });
		const bad = tracker.send([point(new Date(start), 45.46, 9.19, { cell: cell(2 ** 32 - 1) }), point(new Date(start + 10e3), 45.46, 9.19, { cell: cell(100, 70000) })]);
		await waitFor(() => tracker.confirmed() === bad);
		const saved = await db<{ cell_area: number | null; lat: number }[]>`
			SELECT cell_area, lat FROM positions WHERE device_id = ${deviceId} AND time >= ${new Date(start)} AND time <= ${new Date(start + 10e3)}`;
		assert.deepEqual(saved.map(row => [row.cell_area, row.lat]), [[null, 45.46], [null, 45.46]]);
		assert.equal(validCell(cell(2 ** 31 - 1)), true);
		assert.equal(validCell(null), false);

		// Any other value out of range: only its point is discarded, the one next to it is saved
		const mixed = tracker.send([point(new Date(start + 20e3), 45.46, 9.19, { altitude: 99999 }), point(new Date(start + 30e3), 45.46, 9.19)]);
		await waitFor(() => tracker.confirmed() === mixed);
		await tracker.close();
		const rows = await db<{ time: Date }[]>`
			SELECT time FROM positions WHERE device_id = ${deviceId} AND time >= ${new Date(start + 20e3)} AND time <= ${new Date(start + 30e3)}`;
		assert.deepEqual(rows.map(row => row.time.getTime()), [start + 30e3]);
	});

	test("work after the write: failures don't stop the next alarms nor the confirmation, a frame sent again reaches the areas", async () => {
		const ctx = h.server.ctx;
		const [owner] = await db<{ user_id: number }[]>`SELECT user_id FROM device_users WHERE device_id = ${deviceId} AND role = 'owner'`;
		const notifications = async (kind: string) => (await db<{ time: string }[]>`
			SELECT data->>'time' AS time FROM notifications WHERE user_id = ${owner!.user_id} AND device_id = ${deviceId} AND kind = ${kind}`)
			.map(row => row.time);
		const start = Math.floor(Date.now() / 1000 - 3600) * 1000;
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();

		// Two alarm points, the notification of the first one fails: the second one is notified,
		// the frame confirmed, the connection stays open
		const notifier = ctx.notifier as unknown as Record<string, unknown>;
		const notifyEvents = ctx.notifier.notifyEvents.bind(ctx.notifier);
		let calls = 0;
		notifier.notifyEvents = (...args: Parameters<typeof notifyEvents>) => ++calls === 1 ? Promise.reject(new Error("connection refused")) : notifyEvents(...args);
		try {
			const counter = tracker.send([0, 10].map(seconds => point(new Date(start + seconds * 1000), 45.46, 9.19, { events: EVENT.MOTION, status: STATUS.ALARM })));
			await waitFor(() => tracker.confirmed() === counter);
		} finally {
			delete notifier.notifyEvents;
		}
		assert.deepEqual(await notifications("motion"), [new Date(start + 10e3).toISOString()]);
		// The first one is still to be told: tried again, once
		await waitFor(async () => (await notifications("motion")).length === 2);
		await ctx.alarms.resume();
		assert.deepEqual((await notifications("motion")).sort(), [start, start + 10e3].map(time => new Date(time).toISOString()));
		assert.equal((await db`SELECT 1 FROM pending_events WHERE device_id = ${deviceId}`).length, 0);
		assert.equal(tracker.closed, null);

		// An area around the next point: its evaluation fails, the frame is confirmed anyway
		await db`
			INSERT INTO geofences (user_id, device_id, name, lat, lon, radius, inside, checked_at)
			VALUES (${owner!.user_id}, ${deviceId}, 'Garage', 45.5, 9.2, 200, false, ${new Date(start + 10e3)})`;
		const geofences = ctx.geofences as unknown as Record<string, unknown>;
		geofences.evaluate = () => Promise.reject(new Error("connection refused"));
		const inside = () => [point(new Date(start + 20e3), 45.5, 9.2, { status: STATUS.ENGINE_OFF })];
		try {
			const counter = tracker.send(inside());
			await waitFor(() => tracker.confirmed() === counter);
		} finally {
			delete geofences.evaluate;
		}
		assert.deepEqual(await notifications("geofence_enter"), []);
		// The same point again (a confirmation lost): already saved, the area evaluated now
		const again = tracker.send(inside());
		await waitFor(() => tracker.confirmed() === again);
		await waitFor(async () => (await notifications("geofence_enter")).length === 1);
		assert.equal(tracker.closed, null);
		await tracker.close();
	});

	test("shutdown: the queued frames are saved before the database closes, within drainMs", async () => {
		// Past drainMs only the frame in progress is saved, the rest is dropped and logged
		const quick = await Harness.start({}, false, { drainMs: 200 });
		try {
			const tracker = await Tracker.connect(quick, IMEI);
			await tracker.hello();
			const release = await holdFrames();
			const start = drive(tracker, 6, 5);
			await sleep(200);
			await quick.server.gateway.close();
			await release();
			await sleep(300);
			assert.equal(await saved(start), 5);
		} finally {
			await quick.close();
		}

		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const release = await holdFrames();
		const start = drive(tracker, 5, 5);
		await sleep(200);
		stopped = true;
		const closing = h.close();
		await waitFor(() => tracker.closed === 1001);
		// New trackers are sent away meanwhile
		const late = await Tracker.connect(h, IMEI);
		await waitFor(() => late.closed === 1001);
		await sleep(100);
		await release();
		await closing;
		assert.equal(await saved(start), 25);
	});
});
