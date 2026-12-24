import assert from "node:assert/strict";
import { after, before, describe, mock, test } from "node:test";
import { EVENT, STATUS } from "../protocol/protocol.ts";
import { runJobs } from "../server.ts";
import { alertDriving, tripAlerts } from "../services/driving.ts";
import { Notifier, kindsOfEvents } from "../services/notifier.ts";
import { localTime } from "../services/schedule.ts";
import { Harness, Tracker, point, sleep, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";

// Areas with a schedule, low battery of a phone, long stop, speed and hours of the trips

const HOME = { lat: 45.4642, lon: 9.19 };
const AWAY = { lat: 45.4822, lon: 9.19 };
const FAR = { lat: 45.55, lon: 9.3 };

const fix = (secondsAgo: number, where: { lat: number; lon: number }, extra: Record<string, unknown> = {}) =>
	({ time: new Date(Date.now() - secondsAgo * 1000).toISOString(), lat: where.lat, lon: where.lon, accuracy: 10, ...extra });
/** Days of the week (time zone of the platform) from that many seconds ago to now: right also around midnight */
const daysSince = (secondsAgo: number) =>
	[...new Set([Date.now() - secondsAgo * 1000, Date.now()].map(time => localTime(new Date(time), "Europe/Rome").day))].sort();

describe("alerts", { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL not set" }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let phoneId: number;
	let upload: string;
	const path = "/api/phones/positions";

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
		const phone = await h.api("POST", "/api/phones", { token: anna.token, body: { name: "Pixel" } });
		phoneId = phone.body.id;
		upload = phone.body.uploadToken;
		await h.api("POST", `/api/devices/${phoneId}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		await h.sharedSince(phoneId);
	});
	after(async () => {
		await h?.close();
	});

	test("areas with a schedule notify only in their hours", async () => {
		const areas = `/api/devices/${phoneId}/geofences`;
		for (const schedule of [{ days: [], from: "07:00", to: "08:00" }, { days: [8], from: "07:00", to: "08:00" }, { days: [1], from: "25:00", to: "08:00" }]) {
			assert.equal((await h.api("POST", areas, { token: bruno.token, body: { name: "X", ...HOME, radius: 300, schedule } })).status, 400);
		}
		// The days of the points all day / every other day, in the time zone of the platform
		const today = daysSince(60);
		const always = { days: today, from: "00:00", to: "00:00" };
		const never = { days: [1, 2, 3, 4, 5, 6, 7].filter(day => !today.includes(day)), from: "00:00", to: "00:00" };
		const home = await h.api("POST", areas, { token: bruno.token, body: { name: "Casa", ...HOME, radius: 300, notifyExit: true, schedule: always } });
		assert.equal(home.status, 200, JSON.stringify(home.body));
		assert.deepEqual(home.body.schedule, always);
		const school = await h.api("POST", areas, { token: bruno.token, body: { name: "Scuola", ...AWAY, radius: 300, schedule: never } });
		assert.deepEqual(school.body.schedule.days, never.days);
		const plain = await h.api("POST", areas, { token: bruno.token, body: { name: "Parco", ...FAR, radius: 300 } });
		assert.equal(plain.body.schedule, null);

		const live = await h.live(bruno.token);
		await h.api("POST", path, { token: upload, body: { positions: [fix(50, HOME)] } });
		await h.api("POST", path, { token: upload, body: { positions: [fix(40, AWAY, { speed: 30 })] } });
		await waitFor(() => live.of("notification").length === 1);
		await sleep(150);
		// Left home (in its hours); arrived at school outside its hours: followed, not notified
		assert.deepEqual(live.of("notification").map(item => `${item.notification.kind}:${item.notification.data.area}`), ["geofence_exit:Casa"]);
		const list = (await h.api("GET", areas, { token: bruno.token })).body as { name: string; inside: boolean }[];
		assert.equal(list.find(area => area.name === "Scuola")!.inside, true);

		// Schedule changed, removed; the other fields stay
		const changed = await h.api("PATCH", `/api/geofences/${school.body.id}`, { token: bruno.token, body: { schedule: { days: [3, 3, 1], from: "22:00", to: "06:00" } } });
		assert.deepEqual(changed.body.schedule, { days: [1, 3], from: "22:00", to: "06:00" });
		const renamed = await h.api("PATCH", `/api/geofences/${school.body.id}`, { token: bruno.token, body: { name: "Scuola media" } });
		assert.deepEqual(renamed.body.schedule.days, [1, 3]);
		const removed = await h.api("PATCH", `/api/geofences/${school.body.id}`, { token: bruno.token, body: { schedule: null } });
		assert.equal(removed.body.schedule, null);
		assert.equal((await h.api("PATCH", `/api/geofences/${school.body.id}`, { token: bruno.token, body: { schedule: { days: [1] } } })).status, 400);
		for (const area of [home, school, plain]) await h.api("DELETE", `/api/geofences/${area.body.id}`, { token: bruno.token });

		const exported = await h.api("GET", "/api/account/export", { token: bruno.token });
		assert.equal(exported.status, 200);
		live.close();
	});

	test("polygon areas: entered and left by their sides, invalid shapes", async () => {
		const areas = `/api/devices/${phoneId}/geofences`;
		// About 500 x 500 m around HOME; AWAY is 2 km north
		const square: [number, number][] = [[45.462, 9.187], [45.462, 9.193], [45.4665, 9.193], [45.4665, 9.187]];
		const crossed: [number, number][] = [[45.462, 9.187], [45.4665, 9.193], [45.462, 9.193], [45.4665, 9.187]];
		const tiny: [number, number][] = [[45.462, 9.187], [45.462, 9.1871], [45.4621, 9.187]];
		const huge: [number, number][] = [[45, 9], [45, 10], [46, 10], [46, 9]];
		for (const [body, code] of [[{ polygon: crossed }, "polygon_invalid"], [{ polygon: tiny }, "polygon_invalid"], [{ polygon: huge }, "polygon_too_large"],
			[{ polygon: square.slice(0, 2) }, "validation"], [{ lat: 45 }, "validation"], [{ polygon: [[91, 9], [45, 9], [45, 10]] }, "validation"]] as const) {
			const response = await h.api("POST", areas, { token: bruno.token, body: { name: "X", ...body } });
			assert.equal(response.body.error, code, JSON.stringify(body));
		}

		// Newer than the last point of the test before: older points are history, not areas
		await h.api("POST", path, { token: upload, body: { positions: [fix(38, AWAY)] } });
		const created = await h.api("POST", areas, { token: bruno.token, body: { name: "Quartiere", polygon: square, notifyExit: true } });
		assert.equal(created.status, 200, JSON.stringify(created.body));
		assert.deepEqual(created.body.polygon, square);
		assert.equal(created.body.inside, false);
		assert.ok(Math.abs(created.body.lat - 45.46425) < 1e-9 && created.body.radius > 300 && created.body.radius < 400, JSON.stringify(created.body));

		const live = await h.live(bruno.token);
		// Inside; then 20 m out of the east side (within the margin); then far
		await h.api("POST", path, { token: upload, body: { positions: [fix(37, HOME)] } });
		await waitFor(() => live.of("notification").length === 1);
		await h.api("POST", path, { token: upload, body: { positions: [fix(36, { lat: 45.4642, lon: 9.19325 })] } });
		await sleep(150);
		assert.equal(live.of("notification").length, 1);
		await h.api("POST", path, { token: upload, body: { positions: [fix(35, AWAY, { speed: 30 })] } });
		await waitFor(() => live.of("notification").length === 2);
		assert.deepEqual(live.of("notification").map(item => item.notification.kind), ["geofence_enter", "geofence_exit"]);

		// Moved by its vertices; the center alone doesn't move a polygon; back to a circle
		const moved = await h.api("PATCH", `/api/geofences/${created.body.id}`, { token: bruno.token, body: { polygon: square.map(([lat, lon]) => [lat + 0.02, lon]) } });
		assert.equal(moved.body.inside, true);
		const kept = await h.api("PATCH", `/api/geofences/${created.body.id}`, { token: bruno.token, body: { lat: 40 } });
		assert.equal(kept.body.lat, moved.body.lat);
		assert.equal((await h.api("PATCH", `/api/geofences/${created.body.id}`, { token: bruno.token, body: { polygon: crossed } })).body.error, "polygon_invalid");
		const circle = await h.api("PATCH", `/api/geofences/${created.body.id}`, { token: bruno.token, body: { polygon: null, ...HOME, radius: 200 } });
		assert.deepEqual([circle.body.polygon, circle.body.radius, circle.body.inside], [null, 200, false]);
		assert.equal((await h.api("GET", "/api/account/export", { token: bruno.token })).body.areas[0].polygon, null);
		await h.api("DELETE", `/api/geofences/${created.body.id}`, { token: bruno.token });
		live.close();
	});

	test("low battery of a phone: threshold of each friend, once per discharge", async () => {
		const alerts = `/api/devices/${phoneId}/alerts`;
		assert.equal((await h.api("GET", `/api/devices/${phoneId}`, { token: bruno.token })).body.batteryAlert, 20);
		assert.equal((await h.api("GET", `/api/devices/${phoneId}`, { token: anna.token })).body.batteryAlert, undefined);
		// The owner doesn't get it; trackers have no phone battery
		assert.equal((await h.api("PATCH", alerts, { token: anna.token, body: { batteryAlert: 30 } })).body.error, "not_a_shared_phone");
		for (const batteryAlert of [4, 51, 20.5]) {
			assert.equal((await h.api("PATCH", alerts, { token: bruno.token, body: { batteryAlert } })).status, 400);
		}

		const brunoLive = await h.live(bruno.token);
		const annaLive = await h.live(anna.token);
		const battery = async (value: number) => {
			await h.api("POST", path, { token: upload, body: { battery: value } });
			await waitFor(() => brunoLive.of("device").some(message => message.battery === value));
		};
		const received = () => brunoLive.of("notification").filter(item => item.notification.kind === "phone_battery");

		await battery(25);
		await battery(20);
		await waitFor(() => received().length === 1);
		assert.equal(received()[0]!.notification.data.battery, 20);
		assert.equal(received()[0]!.notification.data.device, "Pixel");
		// Lower, a small charge, positions only: nothing new
		await battery(15);
		await battery(28);
		await h.api("POST", path, { token: upload, body: { positions: [fix(30, AWAY)] } });
		await h.api("POST", path, { token: upload, body: { pausedUntil: null } });
		await sleep(150);
		assert.equal(received().length, 1);
		// Charged 10 points above the threshold: the next discharge is notified again
		await battery(35);
		await battery(19);
		await waitFor(() => received().length === 2);

		// A higher threshold starts again; off
		assert.deepEqual((await h.api("PATCH", alerts, { token: bruno.token, body: { batteryAlert: 40 } })).body, { stopAlertHours: null, speedAlert: null, usageSchedule: null, batteryAlert: 40 });
		await battery(18);
		await waitFor(() => received().length === 3);
		const old = await h.session(bruno.id, "app", 16 * 60e3);
		for (const batteryAlert of [null, 30]) {
			assert.equal((await h.api("PATCH", alerts, { token: old, body: { batteryAlert } })).body.error, "step_up_required");
		}
		assert.equal((await h.api("PATCH", alerts, { token: bruno.token, body: { batteryAlert: null } })).body.batteryAlert, null);
		await battery(60);
		await battery(10);
		await sleep(150);
		assert.equal(received().length, 3);
		assert.equal(annaLive.of("notification").length, 0);
		brunoLive.close();
		annaLive.close();
	});

	test("long stop: hours and areas of each user, one per stop", async () => {
		const device = `/api/devices/${phoneId}`;
		const alerts = `${device}/alerts`;
		const annaLive = await h.live(anna.token);
		const brunoLive = await h.live(bruno.token);
		for (const stopAlertHours of [0, 73, 1.5, "2"]) {
			assert.equal((await h.api("PATCH", alerts, { token: anna.token, body: { stopAlertHours } })).status, 400);
		}
		assert.deepEqual((await h.api("PATCH", alerts, { token: anna.token, body: { stopAlertHours: 2 } })).body, { stopAlertHours: 2, speedAlert: null, usageSchedule: null });
		assert.equal((await h.api("GET", device, { token: anna.token })).body.stopAlertHours, 2);
		assert.equal((await h.api("GET", device, { token: bruno.token })).body.stopAlertHours, null);
		assert.equal((await h.api("PATCH", alerts, { token: bruno.token, body: { stopAlertHours: 4 } })).body.stopAlertHours, 4);

		const stops = (live: typeof annaLive) => live.of("notification").filter(item => item.notification.kind === "long_stop");
		const shift = () => h.sql`UPDATE positions SET time = time - interval '2 hours' WHERE device_id = ${phoneId} AND status = 0`;
		// Moving 1 hour ago: not yet
		await h.api("POST", path, { token: upload, body: { positions: [fix(3600, FAR, { speed: 30 }), fix(1, FAR, { speed: 0 })] } });
		await runJobs(h.server.ctx);
		await sleep(100);
		assert.equal(stops(annaLive).length, 0);

		// Moving 3 hours ago, still there: Anna (2 hours), not Bruno (4 hours)
		await shift();
		await runJobs(h.server.ctx);
		await waitFor(() => stops(annaLive).length === 1);
		assert.equal(stops(annaLive)[0]!.notification.data.hours, 2);
		assert.equal(stops(annaLive)[0]!.notification.lat, FAR.lat);
		await runJobs(h.server.ctx);
		await sleep(100);
		assert.equal(stops(annaLive).length, 1);
		assert.equal(stops(brunoLive).length, 0);

		// A new stop inside an area of Anna: a known place for her, not for Bruno
		await h.api("POST", path, { token: upload, body: { positions: [fix(1800, FAR, { speed: 20 }), fix(0, FAR, { speed: 0 })] } });
		await shift();
		await shift();
		const area = await h.api("POST", `${device}/geofences`, { token: anna.token, body: { name: "Lavoro", ...FAR, radius: 300 } });
		assert.equal(area.body.inside, true);
		await runJobs(h.server.ctx);
		await waitFor(() => stops(brunoLive).length === 1);
		assert.equal(stops(brunoLive)[0]!.notification.data.hours, 4);
		assert.equal(stops(annaLive).length, 1);
		// Paused or silent phone: not stopped
		await h.api("DELETE", `/api/geofences/${area.body.id}`, { token: anna.token });
		await h.api("POST", path, { token: upload, body: { pausedUntil: new Date(Date.now() + 3600e3).toISOString() } });
		await runJobs(h.server.ctx);
		await sleep(100);
		assert.equal(stops(annaLive).length, 1);
		await h.api("POST", path, { token: upload, body: { pausedUntil: null } });
		await runJobs(h.server.ctx);
		await waitFor(() => stops(annaLive).length === 2);
		assert.equal(stops(brunoLive).length, 1);

		// Off
		assert.equal((await h.api("PATCH", alerts, { token: anna.token, body: { stopAlertHours: null } })).status, 200);
		assert.equal((await h.api("GET", device, { token: anna.token })).body.stopAlertHours, null);
		annaLive.close();
		brunoLive.close();
	});

	test("areas: a batch sent again after an error is evaluated, an area that fails doesn't stop the others", async () => {
		const device = `/api/devices/${phoneId}`;
		// Newer than the points of the tests before (a few seconds ahead, within the tolerance)
		await h.api("POST", path, { token: upload, body: { positions: [fix(-10, FAR)] } });
		const areas = await Promise.all(["Uno", "Due"].map(name =>
			h.api("POST", `${device}/geofences`, { token: bruno.token, body: { name, ...HOME, radius: 300 } })));
		assert.ok(areas.every(area => area.status === 200 && area.body.inside === false));
		const entered = async () => (await h.sql<{ area: string }[]>`
			SELECT data->>'area' AS area FROM notifications WHERE user_id = ${bruno.id} AND kind = 'geofence_enter' AND data->>'area' IN ('Uno', 'Due')`)
			.map(row => row.area);
		const batch = { positions: [fix(-20, HOME)] };

		// The areas fail before saving their side of the border: 500, the fix is saved anyway
		const geofences = h.server.ctx.geofences as unknown as Record<string, unknown>;
		geofences.evaluate = () => Promise.reject(new Error("connection refused"));
		try {
			assert.equal((await h.api("POST", path, { token: upload, body: batch })).status, 500);
		} finally {
			delete geofences.evaluate;
		}
		assert.deepEqual(await entered(), []);

		// The app sends the batch again: nothing new is saved, the areas are evaluated. The
		// notification of the first area fails: the second one is notified all the same
		const notifyArea = Notifier.prototype.notifyArea;
		let calls = 0;
		const failing = mock.method(Notifier.prototype, "notifyArea", function (this: Notifier, ...args: Parameters<typeof notifyArea>) {
			return ++calls === 1 ? Promise.reject(new Error("connection refused")) : notifyArea.apply(this, args);
		});
		try {
			assert.equal((await h.api("POST", path, { token: upload, body: batch })).status, 500);
		} finally {
			failing.mock.restore();
		}
		assert.equal(calls, 2);
		assert.equal((await entered()).length, 1);

		// Once more: the area that failed is told now, the other one not twice
		for (let i = 0; i < 2; i++) {
			assert.deepEqual((await h.api("POST", path, { token: upload, body: batch })).body, { accepted: 0 });
			assert.deepEqual((await entered()).sort(), ["Due", "Uno"]);
		}
		for (const area of areas) await h.api("DELETE", `/api/geofences/${area.body.id}`, { token: bruno.token });
	});

	test("speed and hours of the trips: each user their own, once per trip, not late points", async () => {
		const device = `/api/devices/${phoneId}`;
		const alerts = `${device}/alerts`;
		// The points go back 25 minutes: their days, even across midnight
		const today = daysSince(1800);
		const always = { days: today, from: "00:00", to: "00:00" };
		const never = { days: [1, 2, 3, 4, 5, 6, 7].filter(day => !today.includes(day)), from: "00:00", to: "00:00" };
		for (const body of [{ speedAlert: 29 }, { speedAlert: 251 }, { speedAlert: 90.5 }, { usageSchedule: { days: [] , from: "00:00", to: "00:00" } }, { usageSchedule: "night" }]) {
			assert.equal((await h.api("PATCH", alerts, { token: anna.token, body })).status, 400, JSON.stringify(body));
		}
		assert.deepEqual((await h.api("PATCH", alerts, { token: anna.token, body: { speedAlert: 90 } })).body,
			{ stopAlertHours: null, speedAlert: 90, usageSchedule: null });
		const viewer = await h.api("PATCH", alerts, { token: bruno.token, body: { speedAlert: 130, usageSchedule: { days: [...today, ...today], from: "00:00", to: "00:00" } } });
		assert.deepEqual([viewer.body.speedAlert, viewer.body.usageSchedule, viewer.body.batteryAlert], [130, always, null]);
		assert.deepEqual([(await h.api("GET", device, { token: anna.token })).body.speedAlert, (await h.api("GET", device, { token: bruno.token })).body.usageSchedule],
			[90, always]);

		const annaLive = await h.live(anna.token);
		const brunoLive = await h.live(bruno.token);
		const of = (live: typeof annaLive, kind: string) => live.of("notification").filter(item => item.notification.kind === kind);
		// Within the last 30 minutes (older points don't notify)
		const base = 1500;
		// A trip: 100 km/h (Anna), then 140 (Bruno): moving in Bruno's hours from the first point
		await h.api("POST", path, { token: upload, body: { positions: [fix(base, HOME, { speed: 50 }), fix(base - 15, AWAY, { speed: 100 })] } });
		await h.api("POST", path, { token: upload, body: { positions: [fix(base - 30, FAR, { speed: 140 }), fix(base - 45, FAR, { speed: 150 })] } });
		await waitFor(() => of(annaLive, "speeding").length === 1 && of(brunoLive, "speeding").length === 1 && of(brunoLive, "usage_hours").length === 1);
		const speeding = of(annaLive, "speeding")[0]!.notification;
		assert.deepEqual([speeding.data.speed, speeding.data.limit, speeding.lat], [100, 90, AWAY.lat]);
		assert.deepEqual([of(brunoLive, "speeding")[0]!.notification.data.speed, of(brunoLive, "speeding")[0]!.notification.data.limit], [140, 130]);
		// The same batch again, then the same trip a few minutes later: nothing more
		await h.api("POST", path, { token: upload, body: { positions: [fix(base - 30, FAR, { speed: 140 })] } });
		await h.api("POST", path, { token: upload, body: { positions: [fix(base - 240, FAR, { speed: 160 })] } });
		await sleep(150);
		assert.equal(of(annaLive, "speeding").length + of(brunoLive, "speeding").length + of(brunoLive, "usage_hours").length + of(annaLive, "usage_hours").length, 3);

		// A new trip after a stop of more than 5 minutes; Bruno's hours never: only the speed
		await h.api("PATCH", alerts, { token: bruno.token, body: { usageSchedule: never } });
		await h.api("POST", path, { token: upload, body: { positions: [fix(base - 600, FAR, { speed: 0 }), fix(base - 615, HOME, { speed: 135 })] } });
		await waitFor(() => of(annaLive, "speeding").length === 2 && of(brunoLive, "speeding").length === 2);
		await sleep(150);
		assert.equal(of(brunoLive, "usage_hours").length, 1);

		// Off; an expired share doesn't notify
		await h.api("PATCH", alerts, { token: anna.token, body: { speedAlert: null } });
		await h.sql`UPDATE device_users SET expires_at = now() - interval '1 minute' WHERE device_id = ${phoneId} AND user_id = ${bruno.id}`;
		await h.api("POST", path, { token: upload, body: { positions: [fix(base - 1200, HOME, { speed: 200 })] } });
		await sleep(150);
		assert.equal(of(annaLive, "speeding").length + of(brunoLive, "speeding").length, 4);
		await h.sql`UPDATE device_users SET expires_at = NULL, speed_alert = NULL, usage_schedule = NULL WHERE device_id = ${phoneId} AND user_id = ${bruno.id}`;
		annaLive.close();
		brunoLive.close();
	});

	test("trips of the alerts: gaps, late points, a failing user doesn't stop the others", async () => {
		const at = (seconds: number, speed: number) => ({ time: new Date(Date.UTC(2026, 0, 1, 12) + seconds * 1000), lat: 45, lon: 9, speed, status: 0, stale: false });
		const now = Date.UTC(2026, 0, 1, 12, 30);
		const fast = (point: { speed: number | null }) => (point.speed ?? 0) > 100;
		// Two trips (a gap of 6 minutes), the second one fast later on
		const points = [at(0, 120), at(60, 130), at(420, 50), at(480, 110)];
		const result = tripAlerts(points, null, fast, now);
		assert.deepEqual(result.notify.map(point => point.speed), [120, 110]);
		assert.equal(result.alertedAt!.getTime(), points[3]!.time.getTime());
		// Already notified up to the second point; points up to then were seen
		assert.deepEqual(tripAlerts(points, points[1]!.time, fast, now).notify.map(point => point.speed), [110]);
		// Not fast: nothing, nothing to remember
		assert.deepEqual(tripAlerts([at(0, 20)], null, fast, now), { notify: [], alertedAt: null });
		// Older than 30 minutes: not notified
		assert.deepEqual(tripAlerts([at(0, 120)], null, fast, now + 3600e3).notify, []);

		// No moving point: nothing read; a user that fails doesn't stop the others
		await alertDriving(h.server.ctx, phoneId, [{ ...at(0, 120), status: 1 }]);
		await h.sql`UPDATE device_users SET speed_alert = 50, speed_alerted_at = NULL WHERE device_id = ${phoneId}`;
		const notifyUser = Notifier.prototype.notifyUser;
		let calls = 0;
		const failing = mock.method(Notifier.prototype, "notifyUser", function (this: Notifier, ...args: Parameters<typeof notifyUser>) {
			return ++calls === 1 ? Promise.reject(new Error("connection refused")) : notifyUser.apply(this, args);
		});
		try {
			await assert.rejects(alertDriving(h.server.ctx, phoneId, [{ ...at(0, 120), time: new Date() }]), /connection refused/);
		} finally {
			failing.mock.restore();
		}
		assert.equal(calls, 2);
		await h.sql`UPDATE device_users SET speed_alert = NULL WHERE device_id = ${phoneId}`;
	});

	test("a kind of alert turned off never hides another one that is on", async () => {
		const car = await h.claim(anna, "860000000000911", "Punto");
		const tracker = await Tracker.connect(h, "860000000000911");
		await tracker.hello();
		const told = async (kinds: string[], events: number, seconds: number) => {
			await h.sql`
				INSERT INTO notification_settings (user_id, device_id, kinds) VALUES (${anna.id}, ${car}, ${kinds})
				ON CONFLICT (user_id, device_id) DO UPDATE SET kinds = excluded.kinds`;
			await h.sql`DELETE FROM notifications WHERE device_id = ${car}`;
			const counter = tracker.send([point(new Date(Math.floor(Date.now() / 1000 - seconds) * 1000), 45.07, 7.68, { status: STATUS.ALARM, events })]);
			await waitFor(() => tracker.confirmed() === counter);
			return (await h.sql<{ kind: string }[]>`SELECT kind FROM notifications WHERE device_id = ${car} ORDER BY id`).map(row => row.kind);
		};
		const { MOTION, TILT, POWER_LOST } = EVENT;
		// A car lifted: tilt when it's on, else the motion
		assert.deepEqual(await told(["motion", "tilt", "power_lost"], MOTION | TILT, 60), ["tilt"]);
		assert.deepEqual(await told(["motion", "power_lost"], MOTION | TILT, 50), ["motion"]);
		assert.deepEqual(await told(["motion", "tilt"], MOTION | POWER_LOST, 40), ["motion"]);
		assert.deepEqual(await told(["tilt"], MOTION, 30), []);
		// Every combination: something is told when at least one of the events is on
		const names = { motion: MOTION, tilt: TILT, power_lost: POWER_LOST };
		for (let events = 1; events < 8; events++) {
			for (let on = 0; on < 8; on++) {
				const all = Object.entries(names);
				const mask = all.reduce((sum, [, bit], i) => events & (1 << i) ? sum | bit : sum, 0);
				const enabled = all.filter((_, i) => on & (1 << i)).map(([kind]) => kind);
				assert.equal(kindsOfEvents(mask, enabled).length > 0, (events & on) !== 0, `${mask} ${enabled}`);
			}
		}
		await tracker.close();
	});
});
