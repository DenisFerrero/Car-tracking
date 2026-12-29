import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { COMMAND, EVENT, FEATURE, STATUS } from "../protocol/protocol.ts";
import { MAX_TRACK_POINTS, THEFT_SECONDS, renewThefts, theftTrack } from "../services/theft.ts";
import { theftReport } from "../services/theft-report.ts";
import { Harness, SKIP, Tracker, point, sleep, waitFor } from "../test/harness.ts";
import type { Live, User } from "../test/harness.ts";

// Stolen cars: declared by the owner, followed by the tracker until found, shown to the police
// with a link and a page to print. Cars carried away without the engine.

const IMEI = "860000000000701";
const OLD_IMEI = "860000000000719";
const NEW = FEATURE.THEFT;
const ACTIVE = FEATURE.THEFT | FEATURE.THEFT_ACTIVE;

describe("theft", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let car: number;
	let tracker: Tracker;
	let live: Live;
	const minutesAgo = (minutes: number) => new Date(Math.floor(Date.now() / 1000 - minutes * 60) * 1000);
	const path = (tail = "", id = car) => `/api/devices/${id}/theft${tail}`;
	const start = (user = anna, id = car) => h.api("POST", path("", id), { token: user.token, body: {} });
	const stop = (id = car) => h.api("DELETE", path("", id), { token: anna.token });
	const device = async (user = anna, id = car) => (await h.api("GET", `/api/devices/${id}`, { token: user.token })).body;
	const thefts = (from: Tracker) => from.commands().flatMap(frame => frame.commands).filter(command => command.id === COMMAND.THEFT);
	const confirm = async () => {
		await waitFor(() => tracker.commands().length > 0);
		tracker.result(tracker.commands().at(-1)!.counter);
	};
	const reconnect = async (features: number) => {
		await tracker.close();
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello("3.1.0", features);
	};
	const send = async (points: ReturnType<typeof point>[]) => {
		const counter = tracker.send(points);
		await waitFor(() => tracker.confirmed() === counter);
	};

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
		car = await h.claim(anna, IMEI, "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello("3.1.0", NEW);
		live = await h.live(anna.token);
	});
	beforeEach(async () => {
		await h.sql`DELETE FROM thefts`;
		await h.sql`DELETE FROM commands`;
		await h.sql`DELETE FROM positions`;
		await h.sql`DELETE FROM notifications`;
		await h.sql`DELETE FROM alarm_incidents`;
		await h.sql`UPDATE devices SET towed_at = NULL`;
		live.messages.length = 0;
		await reconnect(NEW);
	});
	after(async () => {
		live?.close();
		await tracker?.close();
		await h?.close();
	});

	test("plate and chassis number: of the owner only, checked, gone with the vehicle", async () => {
		const patch = (body: unknown, user = anna) => h.api("PATCH", `/api/devices/${car}`, { token: user.token, body });
		assert.equal((await patch({ plate: " ab123cd ", vin: "zfa31200000123456" })).status, 200);
		assert.deepEqual([(await device()).plate, (await device()).vin], ["AB123CD", "ZFA31200000123456"]);
		assert.deepEqual([(await device(bruno)).plate, (await device(bruno)).vin], [undefined, undefined]);
		for (const body of [{ plate: "<b>" }, { plate: "A".repeat(13) }, { vin: "123" }, { vin: "ZFA3120000012345O" }]) {
			assert.equal((await patch(body)).status, 400, JSON.stringify(body));
		}
		assert.equal((await patch({ plate: "XX" }, bruno)).status, 403);
	});

	test("declared without a recent login, ended only with one; the tracker follows", async () => {
		assert.equal((await start(bruno)).status, 403);
		assert.equal((await h.api("GET", path(), { token: bruno.token })).status, 403);
		assert.deepEqual((await h.api("GET", path(), { token: anna.token })).body.theft, null);
		assert.equal((await stop()).status, 404);

		const old = await h.session(anna.id, "app", 16 * 60e3);
		const declared = await h.api("POST", path(), { token: old, body: {} });
		assert.equal(declared.body.theft.state, "waiting");
		assert.deepEqual([(await start()).status, (await start()).body.error], [409, "theft_active"]);
		await waitFor(() => thefts(tracker).length === 1);
		assert.ok(Math.abs((thefts(tracker)[0] as { seconds: number }).seconds - THEFT_SECONDS) < 10);
		await confirm();
		await waitFor(() => live.of("theft").at(-1)?.theft?.state === "active");
		assert.equal((await device()).theft.state, "active");
		assert.equal((await device(bruno)).theft, undefined);

		// The tracker is the only thing that tells where the car is
		const other = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Punto", color: "#1E88E5" } })).body.id;
		for (const [method, url, body] of [
			["POST", `/api/devices/${car}/tracker/move`, { vehicleId: other }], ["DELETE", `/api/devices/${car}/tracker`, undefined],
			["DELETE", `/api/devices/${car}`, undefined], ["POST", `/api/devices/${car}/commands`, { type: "antitheft", seconds: 3600 }]
		] as const) {
			assert.equal((await h.api(method, url, { token: anna.token, body })).body.error, "theft_active", `${method} ${url}`);
		}
		// Not a command of the app
		assert.equal((await h.api("POST", `/api/devices/${car}/commands`, { token: anna.token, body: { type: "theft", seconds: 0 } })).status, 400);

		assert.equal((await h.api("DELETE", path(), { token: old })).body.error, "step_up_required");
		const ended = await stop();
		assert.deepEqual([ended.status, ended.body.theft, ended.body.past.length], [200, null, 1]);
		await waitFor(() => thefts(tracker).length === 2);
		assert.equal((thefts(tracker)[1] as { seconds: number }).seconds, 0);
		await waitFor(() => live.of("theft").at(-1)?.theft === null);
	});

	test("a tracker started again gets it again; one that still has it after the end is told", async () => {
		await start();
		await waitFor(() => thefts(tracker).length === 1);
		await confirm();
		await waitFor(async () => (await device()).theft.state === "active");
		// It remembers: nothing to send
		await reconnect(ACTIVE);
		await sleep(150);
		assert.equal(thefts(tracker).length, 0);
		// Power cut: forgotten
		await reconnect(NEW);
		await waitFor(() => thefts(tracker).length === 1);
		assert.ok((thefts(tracker)[0] as { seconds: number }).seconds > 0);

		await h.sql`DELETE FROM thefts`;
		await h.sql`DELETE FROM commands`;
		await reconnect(ACTIVE);
		await waitFor(() => thefts(tracker).length === 1);
		assert.equal((thefts(tracker)[0] as { seconds: number }).seconds, 0);
	});

	test("renewed before its end, not at every run of the job", async () => {
		await start();
		await waitFor(() => thefts(tracker).length === 1);
		await confirm();
		await waitFor(async () => (await device()).theft.state === "active");
		await renewThefts(h.server.ctx);
		assert.equal(thefts(tracker).length, 1);
		await h.sql`UPDATE commands SET payload = jsonb_set(payload, '{0,until}', to_jsonb(extract(epoch FROM now())::bigint + 86400))`;
		await renewThefts(h.server.ctx);
		await waitFor(() => thefts(tracker).length === 2);
		await renewThefts(h.server.ctx);
		assert.equal(thefts(tracker).length, 2);
	});

	test("an older firmware never gets the command: live tracking instead", async () => {
		const id = await h.claim(anna, OLD_IMEI, "Uno");
		const old = await Tracker.connect(h, OLD_IMEI);
		await old.hello("3.0.0", 0);
		assert.equal((await start(anna, id)).body.theft.state, "outdated");
		await waitFor(() => old.commands().length === 1);
		assert.deepEqual(old.commands()[0]!.commands.map(command => command.id), [COMMAND.LIVE]);
		await renewThefts(h.server.ctx);
		assert.equal(old.commands().length, 1);
		// Even one created for a newer firmware, then changed
		await h.server.ctx.commands.create(id, "theft", 3600, null);
		await sleep(150);
		assert.equal(thefts(old).length, 0);
		assert.equal((await stop(id)).status, 200);
		await old.close();
	});

	test("link for the police: plate and route from the theft on, over with it", async () => {
		await h.api("PATCH", `/api/devices/${car}`, { token: anna.token, body: { plate: "AB123CD" } });
		await send([
			point(minutesAgo(200), 45.0, 7.5, { status: STATUS.MOVING, speed: 50 }), point(minutesAgo(180), 45.07, 7.68, { status: STATUS.ENGINE_OFF, speed: 0 }),
			point(minutesAgo(30), 45.08, 7.69, { status: STATUS.MOVING, speed: 40 }), point(minutesAgo(20), 45.1, 7.7, { status: STATUS.MOVING, speed: 60 })
		]);
		assert.equal((await h.api("POST", path("/links"), { token: anna.token, body: { hours: 72 } })).status, 404);
		const declared = (await start()).body.theft;
		// From the parking the car left, not from now
		assert.ok(Math.abs(Date.parse(declared.since) - minutesAgo(180).getTime()) < 5000);
		for (const hours of [0, 73, 1.5]) assert.equal((await h.api("POST", path("/links"), { token: anna.token, body: { hours } })).status, 400);
		const old = await h.session(anna.id, "app", 16 * 60e3);
		assert.equal((await h.api("POST", path("/links"), { token: old, body: { hours: 72 } })).body.error, "step_up_required");
		assert.equal((await h.api("POST", path("/links"), { token: bruno.token, body: { hours: 72 } })).status, 403);
		const created = (await h.api("POST", path("/links"), { token: anna.token, body: { hours: 72, label: "Carabinieri" } })).body;
		assert.deepEqual(created.links.map((link: { label: string }) => link.label), ["Carabinieri"]);
		// Not among the ordinary links, that have no plate
		assert.deepEqual((await h.api("GET", `/api/devices/${car}/links`, { token: anna.token })).body.links, []);
		const view = (url: string, query = "") => h.api("GET", `/api/public/links/${url.split("/l/")[1]}${query}`);
		const plain = (await h.api("POST", `/api/devices/${car}/links`, { token: anna.token, body: { hours: 2 } })).body;
		assert.equal((await view(plain.url)).body.theft, undefined);

		const page = (await view(created.url)).body;
		assert.equal(page.theft.plate, "AB123CD");
		assert.deepEqual(page.theft.track.map((item: { lat: number }) => item.lat), [45.07, 45.08, 45.1]);
		assert.ok(!JSON.stringify(page).includes(IMEI));
		const last = page.theft.track.at(-1).time;
		assert.deepEqual((await view(created.url, `?after=${encodeURIComponent(last)}`)).body.theft.track, []);
		assert.equal((await view(created.url, "?after=yesterday")).status, 400);

		// A later start hides more, an earlier one shows more
		const since = (date: Date, token = anna.token) => h.api("PATCH", path(), { token, body: { since: date.toISOString() } });
		assert.equal((await since(minutesAgo(25), old)).status, 200);
		assert.equal((await view(created.url)).body.theft.track.length, 1);
		assert.equal((await since(minutesAgo(190), old)).body.error, "step_up_required");
		assert.equal((await since(minutesAgo(190))).status, 200);
		assert.equal((await view(created.url)).body.theft.track.length, 3);
		for (const date of [minutesAgo(-10), minutesAgo(9 * 1440)]) assert.equal((await since(date)).body.error, "theft_since");

		await stop();
		assert.equal((await view(created.url)).status, 404);
		assert.equal((await view(plain.url)).status, 200);
		assert.equal((await since(minutesAgo(10))).status, 404);
	});

	test("report to print: the facts, nothing that runs or loads", async () => {
		await h.api("PATCH", `/api/devices/${car}`, { token: anna.token, body: { name: "Panda <script>alert(1)</script>", plate: "AB123CD", vin: "ZFA31200000123456" } });
		await send([point(minutesAgo(30), 45.08, 7.69, { status: STATUS.MOVING, speed: 40 }), point(minutesAgo(20), 45.1, 7.7, { status: STATUS.MOVING, speed: 60 })]);
		const { id, since } = (await start()).body.theft;
		await h.api("PATCH", path(), { token: anna.token, body: { since: minutesAgo(40).toISOString() } });
		assert.ok(since);
		const get = (user: User, query = "?locale=it") => fetch(`${h.base}${path(`/${id}/report${query}`)}`, { headers: { authorization: `Bearer ${user.token}` } });
		assert.equal((await get(bruno)).status, 403);
		assert.equal((await get(anna, "?locale=fr")).status, 400);
		const response = await get(anna);
		assert.match(response.headers.get("content-disposition")!, /^attachment; filename="furto-AB123CD-/);
		const html = await response.text();
		for (const text of ["AB123CD", "ZFA31200000123456", IMEI, "45.10000, 7.70000", "60 km/h", "<polyline", "Ancora in corso"]) assert.ok(html.includes(text), text);
		assert.ok(!/<script|<img|<link|src=|href=|url\(/i.test(html));
		assert.ok(html.includes("&#60;script&#62;"));
		await stop();
		// It stays after the end, in English too
		assert.match(await (await get(anna, "")).text(), /Theft report[\s\S]*Car found/);
		assert.equal((await fetch(`${h.base}${path("/999999/report")}`, { headers: { authorization: `Bearer ${anna.token}` } })).status, 404);
		await h.api("PATCH", `/api/devices/${car}`, { token: anna.token, body: { name: "Panda" } });
	});

	test("report without positions, without plate; a long route is thinned with both its ends", async () => {
		const now = new Date();
		const base = { locale: "it" as const, timeZone: "Europe/Rome", name: "Panda", model: "", plate: "", vin: "", imei: "", startedAt: now, since: now, endedAt: null, createdAt: now };
		const empty = theftReport({ ...base, track: [], last: [] });
		assert.ok(empty.includes("Nessuna posizione") && empty.includes("non disponibile") && !empty.includes("class=\"plate\""));
		const still = { time: now, lat: 45, lon: 7, speed: null };
		const one = theftReport({ ...base, track: [still], last: [{ ...still, address: "Via Roma 1" }] });
		assert.ok(one.includes("Via Roma 1") && !/NaN|Infinity/.test(one));

		await h.sql`
			INSERT INTO positions (time, device_id, lat, lon, speed, status)
			SELECT now() - make_interval(secs => 5000 - n), ${car}, 45 + n * 0.0001, 7, 50, ${STATUS.MOVING} FROM generate_series(1, 4500) n`;
		const track = await theftTrack(h.sql, car, minutesAgo(120));
		assert.ok(track.length <= MAX_TRACK_POINTS + 2 && track.length > 1000, String(track.length));
		assert.deepEqual([track[0]!.lat.toFixed(4), track.at(-1)!.lat.toFixed(4)], ["45.0001", "45.4500"]);
	});

	test("carried away: told once, far from the parking, not for one wrong fix", async () => {
		const alarm = (ago: number, lat: number, extra = {}) => point(minutesAgo(ago), lat, 7.68, { status: STATUS.ALARM, speed: 30, ...extra });
		const towed = async () => (await h.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM notifications WHERE kind = 'towed'`)[0]!.count;
		await send([point(minutesAgo(300), 45.07, 7.68, { status: STATUS.ENGINE_OFF, speed: 0 })]);
		await send([alarm(20, 45.07, { events: EVENT.TILT })]);
		// A jump of the position, alone
		await send([alarm(19, 45.09)]);
		assert.equal(await towed(), 0);
		await send([alarm(18, 45.0705), alarm(17, 45.073)]);
		assert.equal(await towed(), 0);
		await send([alarm(16, 45.076)]);
		assert.equal(await towed(), 1);
		assert.equal((await device()).incident.kind, "towed");
		await waitFor(() => live.of("notification").some(item => item.notification.kind === "towed"));
		await send([alarm(15, 45.08), alarm(14, 45.09)]);
		assert.equal(await towed(), 1);
		// Parked elsewhere, then taken again
		await send([point(minutesAgo(10), 45.2, 7.68, { status: STATUS.ENGINE_OFF, speed: 0 })]);
		await send([alarm(8, 45.204), alarm(7, 45.21)]);
		assert.equal(await towed(), 2);
	});

	test("a crash in the middle of a trip is not a car carried away", async () => {
		await send([point(minutesAgo(60), 45.07, 7.68, { status: STATUS.ENGINE_OFF, speed: 0 }), point(minutesAgo(30), 45.2, 7.68, { status: STATUS.MOVING, speed: 80 })]);
		await send([20, 19, 18].map((ago, i) => point(minutesAgo(ago), 45.21, 7.68, { status: STATUS.ALARM, speed: 0, events: i === 0 ? EVENT.CRASH : 0 })));
		assert.deepEqual((await h.sql<{ kind: string }[]>`SELECT kind FROM notifications`).map(row => row.kind), ["crash"]);
	});

	test("given away with nothing of before", async () => {
		await start();
		await stop();
		const exported = (await h.api("GET", "/api/account/export", { token: anna.token })).body;
		assert.equal(exported.thefts.length, 1);
		assert.equal(exported.vehicles[0].plate, "AB123CD");
		assert.equal((await h.api("DELETE", `/api/devices/${car}`, { token: anna.token })).status, 200);
		const [row] = await h.sql`SELECT plate, vin, towed_at, (SELECT count(*)::int FROM thefts WHERE device_id = ${car}) AS thefts FROM devices WHERE id = ${car}`;
		assert.deepEqual({ ...row }, { plate: "", vin: "", towed_at: null, thefts: 0 });
	});
});
