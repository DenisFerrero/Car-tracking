import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { EVENT, STATUS } from "../protocol/protocol.ts";
import { averageScore, drivingScore, drivingStyle, splitTrips, toLogbook, tripsOfKind } from "../services/analytics.ts";
import type { TrackPoint } from "../services/analytics.ts";
import { computeDay } from "../services/daily.ts";
import { driverTotals, purgePresence } from "../services/drivers.ts";
import { kindsOfEvents } from "../services/notifier.ts";
import { channelOf, targetRoute } from "../services/push.ts";
import { Harness, SKIP, Tracker, point, waitFor } from "../test/harness.ts";
import type { Live, User } from "../test/harness.ts";
import { summarize } from "./vehicle.ts";

// Driving style (harsh manoeuvres, score), crashes and who drove a trip

const T0 = Date.parse("2026-11-02T07:00:00Z");
const at = (seconds: number, speed: number | null, extra: Partial<TrackPoint> = {}): TrackPoint =>
	({ time: new Date(T0 + seconds * 1000), lat: 45 + seconds / 10_000, lon: 9, speed, status: STATUS.MOVING, stale: false, ...extra });

test("harsh manoeuvres of a tracker: braking, acceleration and turn from the speed around the event", () => {
	const points = [
		at(0, 50), at(5, 30, { events: EVENT.HARSH }), at(10, 32), at(15, 60, { events: EVENT.HARSH }),
		at(20, 62, { events: EVENT.HARSH }), at(25, 140), at(30, 140, { events: EVENT.CRASH | EVENT.HARSH }), at(35, 0, { status: STATUS.ENGINE_OFF })
	];
	const style = drivingStyle(points, false);
	// 140 → 140 with a crash: a turn; the speed changes alone count nothing on a tracker
	assert.deepEqual(style, { harshBrakes: 1, harshAccels: 1, harshTurns: 2, crashes: 1, speeding: 2 / 7 });
	// The first point has nothing before it: a turn
	assert.equal(drivingStyle([at(0, 50, { events: EVENT.HARSH })], false).harshTurns, 1);
	assert.equal(drivingStyle([at(0, null), at(5, 30, { events: EVENT.HARSH })], false).harshTurns, 1);
});

test("harsh manoeuvres of a phone: speed changes between close fixes, one per 10 seconds", () => {
	const points = [
		at(0, 60), at(1, 40), at(2, 20), // -5.6 m/s², then the same braking
		at(20, 50), at(22, 40), // -1.4 m/s²: no
		at(40, 0), at(41, 20), // +5.6 m/s²
		at(60, 20), at(70, 80), // 10 s apart: too far to tell
		at(80, null), at(81, 50), at(81, 90) // no speed, the same second
	];
	assert.deepEqual(drivingStyle(points, true), { harshBrakes: 1, harshAccels: 1, harshTurns: 0, crashes: 0, speeding: 0 });
});

test("score of a trip, of several, and trips with the style", () => {
	const smooth = { harshBrakes: 0, harshAccels: 0, harshTurns: 0, crashes: 0, speeding: 0 };
	assert.equal(drivingScore(smooth, 20), 100);
	// One on a short trip counts as on 10 km: 10 every 100 km
	assert.equal(drivingScore({ ...smooth, harshBrakes: 1 }, 3), 80);
	assert.equal(drivingScore({ ...smooth, harshBrakes: 1, harshTurns: 1 }, 100), 96);
	assert.equal(drivingScore({ ...smooth, speeding: 0.5 }, 100), 75);
	assert.equal(drivingScore({ ...smooth, harshAccels: 9 }, 10), 0);

	assert.equal(averageScore([]), null);
	assert.equal(averageScore([{ score: 100, distanceKm: 30 }, { score: 60, distanceKm: 10 }]), 90);
	assert.equal(averageScore([{ score: 100, distanceKm: 0 }, { score: 50, distanceKm: 0 }]), 75);

	// A trip of a tracker and the same points as a phone
	const track = [at(0, 50), at(30, 20, { events: EVENT.HARSH }), at(60, 60), at(61, 20), at(90, 0, { status: STATUS.ENGINE_OFF })];
	const [trip] = splitTrips(track);
	assert.deepEqual([trip!.harshBrakes, trip!.harshAccels, trip!.harshTurns, trip!.crashes, trip!.score], [1, 0, 0, 0, 80]);
	const [phone] = tripsOfKind("vehicle", track.map(item => ({ ...item, events: 0 })));
	assert.deepEqual([phone!.harshBrakes, phone!.score], [1, 80]);
});

test("crash: its own notification, ringing, on the live map; the motion with it is not told", () => {
	assert.deepEqual(kindsOfEvents(EVENT.CRASH | EVENT.MOTION), []);
	assert.deepEqual(kindsOfEvents(EVENT.CRASH | EVENT.TILT), ["tilt"]);
	assert.deepEqual(kindsOfEvents(EVENT.HARSH), []);
	assert.equal(channelOf("crash"), "alarm");
	assert.equal(targetRoute("crash", 4, { device: "Panda", time: "" }, true), "/devices/4?tab=0");
});

test("drivers of a period and the trip log with them", () => {
	const anna = { id: 1, name: "Anna", source: "phone" as const };
	const bruno = { id: 2, name: "Bruno", source: "manual" as const };
	const totals = driverTotals([
		{ distanceKm: 10, durationMin: 20, score: 100, driver: anna },
		{ distanceKm: 5, durationMin: 10, score: 50, driver: null },
		{ distanceKm: 30, durationMin: 40, score: 80, driver: bruno },
		{ distanceKm: 10, durationMin: 15, score: 60, driver: anna }
	]);
	assert.deepEqual(totals, [
		{ id: 2, name: "Bruno", trips: 1, distanceKm: 30, drivingMin: 40, score: 80 },
		{ id: 1, name: "Anna", trips: 2, distanceKm: 20, drivingMin: 35, score: 80 },
		{ id: null, name: null, trips: 1, distanceKm: 5, drivingMin: 10, score: 50 }
	]);

	const [trip] = splitTrips([at(0, 50), at(30, 50), at(60, 0, { status: STATUS.ENGINE_OFF })]);
	const csv = toLogbook([trip!, { ...trip!, start: new Date(T0 + 3600e3) }], [], "it", "UTC", null, new Map([[T0, "Bruno; il nonno"]])).split("\r\n");
	assert.match(csv[0]!, /;Tipo;Note;Conducente$/);
	assert.match(csv[1]!, /;;;"Bruno; il nonno"$/);
	assert.match(csv[2]!, /;;;$/);
	assert.match(csv[4]!, /^Totale lavoro;;;;;0,0;;;;$/);
	assert.match(toLogbook([trip!], [], "en", "UTC", null, new Map([[T0, "Bruno"]])).split("\r\n")[0]!, /,Note,Driver$/);
});

test("driving style of weeks and months: score weighted by the km of the days", () => {
	const day = (iso: string, km: number, score: number | null, harsh: number) => ({
		day: iso, distanceKm: km, businessKm: 0, personalKm: 0, drivingMin: 30, trips: score === null ? 0 : 1, maxSpeed: 50, restVoltage: null,
		minVoltage: null, trafficBytes: 0, alarms: 0, carAlarms: 0, harshEvents: harsh, drivingScore: score, crashes: harsh > 2 ? 1 : 0
	});
	const [month] = summarize([day("2026-11-01", 30, 100, 0), day("2026-11-02", 10, 60, 3), day("2026-11-03", 0, null, 0)], value => value.slice(0, 7));
	assert.deepEqual([month!.drivingScore, month!.harshEvents, month!.crashes], [90, 3, 1]);
	assert.equal(summarize([day("2026-11-03", 0, null, 0)], value => value)[0]!.drivingScore, null);
});

describe("crashes, driving style and drivers", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let carla: User;
	let dario: User;
	let tracker: Tracker;
	let car: number;
	let annaLive: Live;
	let brunoLive: Live;
	let brunoUpload: string;
	let darioUpload: string;
	const IMEI = "860000000000601";
	const notices = (live: Live, kind: string) => live.of("notification").filter(item => item.notification.kind === kind);
	// The points carry whole seconds
	const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);
	const fix = (seconds: number, extra: Record<string, unknown> = {}) =>
		({ time: secondsAgo(seconds).toISOString(), lat: 45.07, lon: 7.68, accuracy: 10, speed: 40, ...extra });
	const period = () => `from=${encodeURIComponent(secondsAgo(3 * 3600).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}`;
	const trips = async (user = anna) => (await h.api("GET", `/api/devices/${car}/trips?${period()}`, { token: user.token })).body;
	const phone = async (user: User, name: string) => (await h.api("POST", "/api/phones", { token: user.token, body: { name } })).body.uploadToken as string;
	const upload = (token: string, positions: unknown[]) => h.api("POST", "/api/phones/positions", { token, body: { positions } });
	const stays = () => h.sql<{ user_id: number; start: Date; end: Date }[]>`
		SELECT user_id, start, "end" FROM driver_presence WHERE device_id = ${car} ORDER BY start`;
	// A trip of 10 minutes 40 minutes ago: a harsh braking, a turn, a crash
	const tripStart = () => secondsAgo(40 * 60);

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		carla = await h.onboard("carla@example.com", "Carla");
		dario = await h.onboard("dario@example.com", "Dario");
		await h.befriend(anna, bruno);
		await h.befriend(anna, carla);
		car = await h.claim(anna, IMEI, "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		await h.sharedSince(car);
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello("3.2.0");
		annaLive = await h.live(anna.token);
		brunoLive = await h.live(bruno.token);
		brunoUpload = await phone(bruno, "Pixel di Bruno");
		darioUpload = await phone(dario, "Pixel di Dario");
	});
	after(async () => {
		annaLive?.close();
		brunoLive?.close();
		await tracker?.close();
		await h?.close();
	});

	test("a crash: the owner and the viewer, at once; the motion with it is not told", async () => {
		const sent = tracker.send([point(secondsAgo(4000), 45.05, 7.66, { status: STATUS.ALARM, events: EVENT.CRASH | EVENT.MOTION })]);
		await waitFor(() => tracker.confirmed() === sent);
		await waitFor(() => notices(annaLive, "crash").length === 1 && notices(brunoLive, "crash").length === 1);
		assert.equal(notices(annaLive, "motion").length, 0);
		assert.equal(notices(annaLive, "crash")[0]!.notification.data.device, "Panda");
	});

	test("trips with their style; the phone of a viewer in the car makes him the driver, without its fixes", async () => {
		const start = tripStart().getTime();
		const step = (n: number, speed: number, extra = {}) => point(new Date(start + n * 60e3), 45.07 + n * 0.002, 7.68, { speed, ...extra });
		const sent = tracker.send([
			step(0, 30), step(1, 60), step(2, 40, { events: EVENT.HARSH }), step(3, 42, { events: EVENT.HARSH }), step(4, 50),
			step(5, 50, { events: EVENT.CRASH }), step(6, 0, { status: STATUS.ENGINE_OFF })
		]);
		await waitFor(() => tracker.confirmed() === sent);

		// Bruno's phone recognized the car: from a minute before the start to the end. The fixes
		// have the times of the trip, not an age: the clock moves on between two calls
		const fixAt = (minutes: number) => fix(0, { time: new Date(start + minutes * 60e3).toISOString(), vehicleId: car });
		assert.deepEqual((await upload(brunoUpload, [fixAt(-1), fixAt(3)])).body, { accepted: 0 });
		assert.deepEqual((await upload(brunoUpload, [fixAt(6)])).body, { accepted: 0 });
		// Dario doesn't see the car: nothing
		assert.deepEqual((await upload(darioUpload, [fixAt(2)])).body, { accepted: 0 });
		const rows = await stays();
		assert.deepEqual(rows.map(row => row.user_id), [bruno.id]);
		assert.equal(rows[0]!.end.getTime() - rows[0]!.start.getTime(), 7 * 60e3);
		// No fixes of Bruno in the car nor as Bruno
		const [counted] = await h.sql<{ count: number }[]>`
			SELECT count(*)::int AS count FROM positions p JOIN device_users du ON du.device_id = p.device_id
			WHERE du.user_id = ${bruno.id} AND du.role = 'owner'`;
		assert.equal(counted!.count, 0);

		const body = await trips();
		const trip = body.trips.at(-1);
		assert.deepEqual([trip.harshBrakes, trip.harshAccels, trip.harshTurns, trip.crashes], [1, 0, 1, 1]);
		assert.equal(trip.score, 60);
		assert.deepEqual(trip.driver, { id: bruno.id, name: "Bruno", source: "phone" });
		assert.deepEqual([body.totals.harshBrakes, body.totals.harshTurns, body.totals.crashes], [1, 1, 1]);
		assert.equal(body.totals.score, 60);
		assert.deepEqual(body.drivers.map((item: { id: number }) => item.id), [bruno.id]);
		// A later stay of Bruno, 20 minutes after: a new one
		await upload(brunoUpload, [fixAt(26)]);
		assert.equal((await stays()).length, 2);
	});

	test("the owner chooses the driver of a trip; the friends of the owner can be chosen, not the others", async () => {
		const choices = (await h.api("GET", `/api/devices/${car}/drivers`, { token: anna.token })).body.drivers;
		assert.deepEqual(choices.map((user: { name: string }) => user.name), ["Anna", "Bruno", "Carla"]);
		assert.equal((await h.api("GET", `/api/devices/${car}/drivers`, { token: bruno.token })).status, 403);

		const start = (await trips()).trips.at(-1).start;
		const tag = (body: Record<string, unknown>) => h.api("PUT", `/api/devices/${car}/trips/tag`, { token: anna.token, body: { start, purpose: null, note: "", ...body } });
		const refused = await tag({ driverId: dario.id });
		assert.deepEqual([refused.status, refused.body.error], [400, "invalid_driver"]);
		assert.equal((await tag({ driverId: carla.id })).status, 200);
		assert.deepEqual((await trips()).trips.at(-1).driver, { id: carla.id, name: "Carla", source: "manual" });
		// The purpose without the driver: the driver stays
		await tag({ purpose: "business" });
		const kept = (await trips()).trips.at(-1);
		assert.deepEqual([kept.purpose, kept.driver.name], ["business", "Carla"]);
		// The driver removed: the phones decide again; nothing left: the tag goes
		await tag({ purpose: null, driverId: null });
		assert.deepEqual((await trips()).trips.at(-1).driver.source, "phone");
		const [counted] = await h.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM trip_tags WHERE device_id = ${car}`;
		assert.equal(counted!.count, 0);

		// The trip log of the month with the drivers
		const month = new Date(start).toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 7);
		const csv: string = (await h.api("GET", `/api/devices/${car}/logbook?month=${month}`, { token: anna.token })).body;
		assert.match(csv.split("\r\n")[0]!, /(,Note,Driver|;Note;Conducente)$/);
		assert.match(csv, /Bruno/);
	});

	test("driving style of the day, the stays in the export of the driver and their end", async () => {
		const day = tripStart().toLocaleDateString("sv-SE", { timeZone: h.server.ctx.config.TIMEZONE });
		const stats = await computeDay(h.sql, h.server.ctx.config.TIMEZONE, { id: car, kind: "tracker" }, day);
		assert.deepEqual([stats.harshEvents, stats.drivingScore, stats.crashes], [2, 60, 2]);
		// The harsh manoeuvres alone are not alarms: the crashes (and the motion with the first) are
		assert.equal(stats.alarms, 2);

		const exported = (await h.api("GET", "/api/account/export", { token: bruno.token })).body;
		assert.equal(exported.driving.length, 2);
		assert.equal(exported.driving[0].deviceId, car);

		await h.sql`UPDATE driver_presence SET start = now() - interval '400 days', "end" = now() - interval '400 days' WHERE device_id = ${car} AND start = (SELECT min(start) FROM driver_presence WHERE device_id = ${car})`;
		await purgePresence(h.sql, 365);
		assert.equal((await stays()).length, 1);
	});

	test("the owner of a vehicle driving it: the fixes in the vehicle and the stay", async () => {
		const annaUpload = await phone(anna, "Pixel di Anna");
		const vehicle = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Punto" } })).body.id;
		assert.deepEqual((await upload(annaUpload, [fix(30, { vehicleId: vehicle }), fix(20, { vehicleId: vehicle })])).body, { accepted: 2 });
		const [stay] = await h.sql<{ user_id: number }[]>`SELECT user_id FROM driver_presence WHERE device_id = ${vehicle}`;
		assert.equal(stay!.user_id, anna.id);
	});
});
