import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { EVENT, STATUS } from "../protocol/protocol.ts";
import { runIncidents } from "../services/incidents.ts";
import { MAX_QUIET_PLACES, addQuietPlace, runSilence } from "../services/silence.ts";
import { Harness, SKIP, Tracker, point, waitFor } from "../test/harness.ts";
import type { Live, User } from "../test/harness.ts";

// Alarms that wait for an answer: opened with their notification, told again, then to the person
// chosen by the owner, closed by who answers first. Trackers silent in the middle of a trip or of
// an alarm, the places where it's normal.

describe("alarms without an answer", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let carla: User;
	let car: number;
	let tracker: Tracker;
	let annaLive: Live;
	let brunoLive: Live;
	const IMEI = "860000000000601";
	const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);
	const device = async (user: User) => (await h.api("GET", `/api/devices/${car}`, { token: user.token })).body;
	const notices = (live: Live, kind: string) => live.of("notification").filter(item => item.notification.kind === kind);
	const kindsOf = async (user: User) => (await h.sql<{ kind: string }[]>`SELECT kind FROM notifications WHERE user_id = ${user.id} ORDER BY id`).map(row => row.kind);
	const follow = (user: User, body: unknown, token = user.token) => h.api("PATCH", `/api/devices/${car}/alarm-followup`, { token, body });
	const seen = (user: User, id: number) => h.api("POST", `/api/alarms/${id}/seen`, { token: user.token });
	/** An alarm point; its incident, null when it opens none */
	let clock = 1500;
	const alarm = async (events: number, ago = clock--): Promise<{ id: number; kind: string; contactTold: boolean } | null> => {
		const counter = tracker.send([point(secondsAgo(ago), 45.07, 7.68, { status: STATUS.ALARM, speed: 0, events })]);
		await waitFor(() => tracker.confirmed() === counter);
		return (await device(anna)).incident ?? null;
	};
	const wait = (minutes: number) => h.sql`UPDATE alarm_incidents SET opened_at = opened_at - ${`${minutes} minutes`}::interval WHERE closed_at IS NULL`;

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		carla = await h.onboard("carla@example.com", "Carla");
		await h.befriend(anna, bruno);
		car = await h.claim(anna, IMEI, "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		await h.sharedSince(car);
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		annaLive = await h.live(anna.token);
		brunoLive = await h.live(bruno.token);
	});
	beforeEach(async () => {
		await h.sql`DELETE FROM alarm_incidents`;
		await h.sql`DELETE FROM notifications`;
		annaLive.messages.length = 0;
		brunoLive.messages.length = 0;
	});
	after(async () => {
		annaLive?.close();
		brunoLive?.close();
		await tracker?.close();
		await h?.close();
	});

	test("the person to tell: only who sees the vehicle; less of it with a recent login", async () => {
		const path = `/api/devices/${car}/alarm-followup`;
		assert.deepEqual((await h.api("GET", path, { token: anna.token })).body, { repeat: true, motion: false, contactId: null });
		assert.equal((await h.api("GET", path, { token: bruno.token })).status, 403);
		assert.equal((await h.api("GET", path, { token: carla.token })).status, 404);
		for (const contactId of [carla.id, anna.id, 999999]) assert.equal((await follow(anna, { contactId })).body.error, "not_a_viewer");
		assert.equal((await follow(anna, { extra: 1 })).status, 400);
		assert.equal((await follow(bruno, { contactId: bruno.id })).status, 403);

		// More protection: at once. Less: a recent login
		const old = await h.session(anna.id, "app", 16 * 60e3);
		assert.deepEqual((await follow(anna, { contactId: bruno.id, motion: true }, old)).body, { repeat: true, motion: true, contactId: bruno.id });
		for (const body of [{ contactId: null }, { motion: false }, { repeat: false }]) {
			assert.equal((await follow(anna, body, old)).body.error, "step_up_required", JSON.stringify(body));
		}
		assert.equal((await follow(anna, { contactId: bruno.id }, old)).status, 200);
		// A choice refused leaves the one of before
		assert.equal((await follow(anna, { contactId: carla.id })).status, 400);
		assert.equal((await h.api("GET", path, { token: anna.token })).body.contactId, bruno.id);
		assert.deepEqual((await follow(anna, { motion: false })).body, { repeat: true, motion: false, contactId: bruno.id });
	});

	test("told again to the owner, then to the contact, whose answer the owner learns", async () => {
		const incident = (await alarm(EVENT.POWER_LOST | EVENT.MOTION))!;
		assert.deepEqual([incident.kind, incident.contactTold], ["power_lost", false]);
		await waitFor(() => annaLive.of("incident").length === 1);
		assert.equal(annaLive.of("incident")[0]!.incident.id, incident.id);
		assert.equal((await device(bruno)).incident, undefined);
		assert.equal((await seen(bruno, incident.id)).status, 404);

		await runIncidents(h.server.ctx);
		assert.deepEqual(await kindsOf(bruno), []);
		await wait(3);
		await runIncidents(h.server.ctx);
		const state = async () => (await h.sql<{ repeated: boolean; told: boolean }[]>`
			SELECT repeated_at IS NOT NULL AS repeated, escalated_at IS NOT NULL AS told FROM alarm_incidents WHERE id = ${incident.id}`)[0];
		assert.deepEqual(await state(), { repeated: true, told: false });
		// The same notification once more, not another one in the inbox
		assert.deepEqual(await kindsOf(anna), ["power_lost"]);

		await wait(3);
		await runIncidents(h.server.ctx);
		await runIncidents(h.server.ctx);
		assert.deepEqual(await kindsOf(bruno), ["alarm_contact"]);
		await waitFor(() => notices(brunoLive, "alarm_contact").length === 1 && brunoLive.of("incident").length === 1);
		assert.deepEqual([notices(brunoLive, "alarm_contact")[0]!.notification.data.by, (await device(bruno)).incident.id], ["Anna", incident.id]);
		assert.equal((await device(anna)).incident.contactTold, true);

		assert.equal((await seen(carla, incident.id)).status, 404);
		assert.deepEqual((await seen(bruno, incident.id)).body, { ok: true, closed: true, by: "Bruno" });
		// The second one learns who was first
		assert.deepEqual((await seen(anna, incident.id)).body, { ok: true, closed: false, by: "Bruno" });
		await waitFor(() => notices(annaLive, "alarm_seen").length === 1);
		assert.equal(notices(annaLive, "alarm_seen")[0]!.notification.data.by, "Bruno");
		assert.deepEqual([(await device(anna)).incident, (await device(bruno)).incident], [undefined, undefined]);
		await waitFor(() => brunoLive.of("incident").at(-1)!.incident === null && annaLive.of("incident").at(-1)!.incident === null);
	});

	test("seen by the owner before: nobody else is told; the next alarms belong to it for a while", async () => {
		const incident = (await alarm(EVENT.TILT))!;
		// Another alarm joins it
		const joined = (await alarm(EVENT.POWER_LOST))!;
		assert.deepEqual([joined.id, joined.kind], [incident.id, "power_lost"]);
		assert.equal((await seen(anna, incident.id)).body.closed, true);
		await wait(10);
		await runIncidents(h.server.ctx);
		assert.deepEqual(await kindsOf(bruno), []);
		assert.equal(await alarm(EVENT.TILT), null);
		// A crash is always something new
		const crash = (await alarm(EVENT.CRASH))!;
		assert.equal(crash.kind, "crash");
		await seen(anna, crash.id);
		await h.sql`UPDATE alarm_incidents SET closed_at = closed_at - interval '11 minutes'`;
		assert.notEqual(await alarm(EVENT.TILT), null);
	});

	test("the motion only when the owner wants it; an alarm of hours ago chases nobody", async () => {
		assert.equal(await alarm(EVENT.MOTION), null);
		assert.equal(await alarm(EVENT.TILT, 2 * 3600), null);
		assert.deepEqual(await kindsOf(anna), ["motion", "tilt"]);
		await follow(anna, { motion: true });
		assert.equal((await alarm(EVENT.MOTION))!.kind, "motion");
		await follow(anna, { motion: false });
	});

	test("without repetitions the contact is told anyway; a share ended takes the contact away", async () => {
		await follow(anna, { repeat: false });
		const incident = (await alarm(EVENT.TILT))!;
		await wait(7);
		await runIncidents(h.server.ctx);
		const [row] = await h.sql<{ repeated_at: Date | null }[]>`SELECT repeated_at FROM alarm_incidents WHERE id = ${incident.id}`;
		assert.equal(row!.repeated_at, null);
		assert.deepEqual(await kindsOf(bruno), ["alarm_contact"]);

		await h.sql`UPDATE device_users SET expires_at = now() - interval '1 second' WHERE device_id = ${car} AND user_id = ${bruno.id}`;
		assert.equal((await seen(bruno, incident.id)).status, 404);
		assert.equal((await h.api("GET", `/api/devices/${car}/alarm-followup`, { token: anna.token })).body.contactId, null);
		brunoLive.messages.length = 0;
		await seen(anna, incident.id);
		assert.deepEqual(await kindsOf(bruno), ["alarm_contact"]);
		assert.equal(brunoLive.of("incident").length, 0);
		await h.sql`UPDATE device_users SET expires_at = NULL WHERE device_id = ${car} AND user_id = ${bruno.id}`;
		await follow(anna, { repeat: true });
	});

	test("an alarm of before the share is not told to the contact", async () => {
		await h.sql`UPDATE device_users SET created_at = now() WHERE device_id = ${car} AND user_id = ${bruno.id}`;
		await alarm(EVENT.TILT);
		await wait(7);
		await runIncidents(h.server.ctx);
		assert.deepEqual(await kindsOf(bruno), []);
		await h.sharedSince(car);
	});

	test("the pause of the antitheft is an answer; nobody at all: over after a day, then removed", async () => {
		await alarm(EVENT.TILT);
		assert.equal((await h.api("POST", `/api/devices/${car}/commands`, { token: anna.token, body: { type: "antitheft", seconds: 3600 } })).status, 200);
		assert.equal((await device(anna)).incident, undefined);
		await h.sql`DELETE FROM alarm_incidents`;

		await alarm(EVENT.TILT);
		await wait(25 * 60);
		await runIncidents(h.server.ctx);
		const [row] = await h.sql<{ closed_as: string }[]>`SELECT closed_as FROM alarm_incidents`;
		assert.equal(row!.closed_as, "expired");
		await h.sql`UPDATE alarm_incidents SET closed_at = now() - interval '31 days'`;
		await runIncidents(h.server.ctx);
		assert.equal((await h.sql`SELECT 1 FROM alarm_incidents`).length, 0);
	});

	test("a tracker removed: nobody has to answer; released: nothing left", async () => {
		const other = "860000000000602";
		const id = await h.claim(anna, other, "Punto");
		await h.sql`INSERT INTO alarm_incidents (device_id, user_id, kind, last_kind, happened_at, last_at) VALUES (${id}, ${anna.id}, 'tilt', 'tilt', now(), now())`;
		await h.sql`INSERT INTO silences (device_id, reason, since, last_seen_at) VALUES (${id}, 'trip', now(), now())`;
		await h.sql`INSERT INTO quiet_places (device_id, lat, lon, learned) VALUES (${id}, 45, 7, true)`;
		assert.equal((await h.api("DELETE", `/api/devices/${id}/tracker`, { token: anna.token })).status, 200);
		const [row] = await h.sql<{ closed_as: string }[]>`SELECT closed_as FROM alarm_incidents WHERE device_id = ${id}`;
		assert.equal(row!.closed_as, "removed");
		assert.equal((await h.sql`SELECT 1 FROM silences WHERE device_id = ${id} AND ended_at IS NULL`).length, 0);
		const exported = (await h.api("GET", "/api/account/export", { token: anna.token })).body;
		assert.deepEqual([exported.alarms.length, exported.quietPlaces[0].lat], [1, 45]);
		assert.equal((await h.api("DELETE", `/api/devices/${id}`, { token: anna.token })).status, 200);
		for (const table of ["alarm_incidents", "silences", "quiet_places"]) {
			assert.equal((await h.sql`SELECT 1 FROM ${h.sql(table)} WHERE device_id = ${id}`).length, 0, table);
		}
	});

	test("an alarm just before a restart of the server is told again after it", async () => {
		await alarm(EVENT.TILT);
		await wait(4);
		annaLive.close();
		brunoLive.close();
		await tracker.close();
		await h.close();
		h = await Harness.start({}, false);
		await runIncidents(h.server.ctx);
		const [row] = await h.sql<{ repeated_at: Date | null }[]>`SELECT repeated_at FROM alarm_incidents`;
		assert.notEqual(row!.repeated_at, null);
		annaLive = await h.live(anna.token);
		brunoLive = await h.live(bruno.token);
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
	});
});

describe("silent trackers", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	const LONG_AGO = 0;
	let next = 701;
	const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);
	const run = (startedAt = LONG_AGO) => runSilence(h.server.ctx, h.server.gateway, startedAt);
	const kindsOf = async (id: number) => (await h.sql<{ kind: string }[]>`SELECT kind FROM notifications WHERE device_id = ${id} ORDER BY id`).map(row => row.kind);
	const places = async (id: number) => (await h.api("GET", `/api/devices/${id}/quiet-places`, { token: anna.token })).body;
	/** A car of Anna whose tracker sent these points and is gone */
	const car = async (points: Parameters<typeof point>[], lost = false) => {
		const imei = `860000000000${next++}`;
		const id = await h.claim(anna, imei, "Panda");
		const tracker = await Tracker.connect(h, imei);
		await tracker.hello();
		tracker.send(points.map(args => point(...args)));
		await waitFor(async () => (await h.sql`SELECT 1 FROM positions WHERE device_id = ${id}`).length === points.length);
		if (lost) tracker.socket.terminate();
		else await tracker.close();
		await waitFor(() => !h.server.gateway.isConnected(imei));
		return { id, imei };
	};
	const gone = (id: number, minutes: number) => h.sql`
		UPDATE devices SET last_seen_at = now() - ${`${minutes} minutes`}::interval, link_lost_at = link_lost_at - ${`${minutes} minutes`}::interval WHERE id = ${id}`;
	/** Back with these points, and the time for the kept ones has passed */
	const back = async (imei: string, id: number, points: Parameters<typeof point>[]) => {
		const tracker = await Tracker.connect(h, imei);
		await tracker.hello();
		const [before] = await h.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM positions WHERE device_id = ${id}`;
		if (points.length > 0) tracker.send(points.map(args => point(...args)));
		await waitFor(async () => (await h.sql`SELECT 1 FROM positions WHERE device_id = ${id}`).length === before!.count + points.length);
		await tracker.close();
		await h.sql`UPDATE devices SET last_seen_at = now() - interval '3 minutes' WHERE id = ${id}`;
	};

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
	});
	after(async () => {
		await h?.close();
	});

	test("in the middle of a trip: told once, after the time; learned when it was an ordinary trip", async () => {
		const { id, imei } = await car([[secondsAgo(1260), 45.07, 7.68], [secondsAgo(1200), 45.08, 7.69]]);
		await gone(id, 10);
		await run();
		assert.deepEqual(await kindsOf(id), []);
		await gone(id, 20);
		// The server has just started: the tracker could not have written before
		await run(Date.now() - 60e3);
		assert.deepEqual(await kindsOf(id), []);
		await run();
		await run();
		assert.deepEqual(await kindsOf(id), ["silence"]);
		const detail = (await h.api("GET", `/api/devices/${id}`, { token: anna.token })).body;
		assert.equal(detail.incident.kind, "silence");
		const listed = await places(id);
		assert.deepEqual([listed.places.length, listed.lastSilence.after, listed.lastSilence.lat], [0, "trip", 45.08]);

		// A garage: the points kept meanwhile end with the engine off
		await back(imei, id, [[secondsAgo(1100), 45.081, 7.691], [secondsAgo(1000), 45.081, 7.691, { status: STATUS.ENGINE_OFF, speed: 0 }]]);
		await h.sql`UPDATE silences SET last_seen_at = last_seen_at - interval '1 hour'`;
		await run();
		assert.deepEqual(await kindsOf(id), ["silence", "online"]);
		assert.equal((await h.api("GET", `/api/devices/${id}`, { token: anna.token })).body.incident, undefined);
		assert.deepEqual((await places(id)).places.map((place: any) => [place.lat, place.learned]), [[45.08, true]]);

		// The next trip that ends there says nothing
		const again = await Tracker.connect(h, imei);
		await again.hello();
		again.send([point(secondsAgo(30), 45.0805, 7.6905)]);
		await waitFor(async () => (await h.sql`SELECT 1 FROM positions WHERE device_id = ${id}`).length === 5);
		await again.close();
		await gone(id, 20);
		await run();
		assert.equal((await kindsOf(id)).filter(kind => kind === "silence").length, 1);
		const [quiet] = await h.sql<{ quiet: boolean }[]>`SELECT quiet FROM silences WHERE device_id = ${id} AND ended_at IS NULL`;
		assert.equal(quiet!.quiet, true);

		// The place removed: only one's own
		const [place] = (await places(id)).places;
		assert.equal((await h.api("DELETE", `/api/devices/${id}/quiet-places/999999`, { token: anna.token })).status, 404);
		assert.deepEqual((await h.api("DELETE", `/api/devices/${id}/quiet-places/${place.id}`, { token: anna.token })).body.places, []);
	});

	test("a trip ended, a tracker connected or unreachable for long: nothing", async () => {
		const { id } = await car([[secondsAgo(1300), 45.07, 7.68], [secondsAgo(1200), 45.07, 7.68, { status: STATUS.ENGINE_OFF, speed: 0 }]]);
		await gone(id, 60);
		const moving = await car([[secondsAgo(1200), 45.07, 7.68]]);
		// The notice of the tracker not reachable is for this one
		await gone(moving.id, 10 * 60);
		await run();
		assert.deepEqual([await kindsOf(id), await kindsOf(moving.id)], [[], []]);
		const tracker = await Tracker.connect(h, moving.imei);
		await tracker.hello();
		await gone(moving.id, 20);
		await run();
		assert.deepEqual(await kindsOf(moving.id), []);
		await tracker.close();
	});

	test("during an alarm: only without the regular end of the connection, also in a quiet place, never learned", async () => {
		const ALARM = { status: STATUS.ALARM, speed: 0, events: EVENT.TILT };
		const regular = await car([[secondsAgo(1200), 45.07, 7.68, ALARM]]);
		await gone(regular.id, 20);
		const { id, imei } = await car([[secondsAgo(1200), 45.07, 7.68, ALARM]], true);
		await waitFor(async () => (await h.sql`SELECT 1 FROM devices WHERE id = ${id} AND link_lost_at IS NOT NULL`).length === 1);
		await addQuietPlace(h.sql, id, { lat: 45.07, lon: 7.68 }, true);
		await run();
		assert.deepEqual(await kindsOf(id), ["tilt"]);
		await gone(id, 11);
		await run();
		assert.deepEqual([await kindsOf(regular.id), await kindsOf(id)], [["tilt"], ["tilt", "silence"]]);
		const old = await h.session(anna.id, "app", 16 * 60e3);
		assert.equal((await h.api("POST", `/api/devices/${id}/quiet-places`, { token: old })).body.error, "step_up_required");
		assert.equal((await h.api("POST", `/api/devices/${id}/quiet-places`, { token: anna.token })).body.error, "no_silence");

		// Back: the alarm still waits for an answer
		await back(imei, id, [[secondsAgo(600), 45.2, 7.8, { status: STATUS.ALARM }]]);
		await h.sql`UPDATE silences SET last_seen_at = last_seen_at - interval '1 hour'`;
		await run();
		assert.deepEqual(await kindsOf(id), ["tilt", "silence", "online"]);
		assert.equal((await h.api("GET", `/api/devices/${id}`, { token: anna.token })).body.incident.kind, "silence");
		assert.equal((await places(id)).places.length, 1);
	});

	test("it's normal here: chosen by the owner, near ones once, a limit", async () => {
		const { id } = await car([[secondsAgo(1200), 45.5, 7.5]]);
		await gone(id, 20);
		await run();
		const chosen = await h.api("POST", `/api/devices/${id}/quiet-places`, { token: anna.token });
		assert.deepEqual(chosen.body.places.map((place: any) => [place.lat, place.learned]), [[45.5, false]]);
		assert.equal((await h.api("GET", `/api/devices/${id}`, { token: anna.token })).body.incident, undefined);
		await addQuietPlace(h.sql, id, { lat: 45.501, lon: 7.5 }, true);
		assert.equal((await places(id)).places.length, 1);
		for (let i = 1; i < MAX_QUIET_PLACES; i++) await addQuietPlace(h.sql, id, { lat: 45.5 + i / 10, lon: 7.5 }, true);
		// Full: the oldest learned leaves, the one chosen stays
		await addQuietPlace(h.sql, id, { lat: 40, lon: 7.5 }, true);
		const all = (await places(id)).places;
		assert.equal(all.length, MAX_QUIET_PLACES);
		assert.ok(all.some((place: any) => !place.learned) && !all.some((place: any) => place.lat === 45.6));
		await h.sql`UPDATE quiet_places SET learned = false WHERE device_id = ${id}`;
		await assert.rejects(addQuietPlace(h.sql, id, { lat: 41, lon: 7.5 }, true), /At most 50/);
	});

	test("a check that fails doesn't stop the others; old ones removed", async () => {
		const { id } = await car([[secondsAgo(1200), 46, 7.5]]);
		await gone(id, 20);
		const ctx = h.server.ctx;
		const broken = { ...ctx, notifier: { together: async () => { throw new Error("broken"); } } } as unknown as typeof ctx;
		await assert.rejects(runSilence(broken, h.server.gateway, LONG_AGO), /broken/);
		await run();
		assert.deepEqual(await kindsOf(id), ["silence"]);
		await h.sql`UPDATE silences SET ended_at = now() - interval '91 days' WHERE device_id = ${id}`;
		await run();
		assert.equal((await h.sql`SELECT 1 FROM silences WHERE device_id = ${id} AND ended_at IS NOT NULL`).length, 0);
	});
});
