import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { COMMAND, EVENT, STATUS } from "../protocol/protocol.ts";
import { canSee } from "../services/access.ts";
import { Harness, Tracker, point, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";

// Vehicles and trackers: a tracker paired in a vehicle of the user, moved to another
// vehicle (the previous one keeps its history), removed, archived vehicles

const IMEI = "860000000000052";
const OTHER = "860000000000060";

describe("trackers installed in vehicles", { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL not set" }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
	});

	after(async () => {
		await h.close();
	});

	const device = async (user: User, id: number) => (await h.api("GET", `/api/devices/${id}`, { token: user.token })).body;
	const kind = async (id: number) => (await h.sql<{ kind: string }[]>`SELECT kind FROM devices WHERE id = ${id}`)[0]?.kind;

	test("paired in a vehicle of the user: the vehicle keeps its history and gets the tracker", async () => {
		const vehicle = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Panda", fuelType: "lpg" } })).body.id as number;
		await h.api("PUT", `/api/devices/${vehicle}/odometer`, { token: anna.token, body: { km: 52000 } });
		// The tracker is powered on before the pairing: it has a row and a connection
		const tracker = await Tracker.connect(h, IMEI);
		const free = await tracker.hello();
		const code = h.server.ctx.secrets.pairingCode(IMEI);

		// Name of a new vehicle or an existing vehicle, not both or none
		assert.equal((await h.api("POST", "/api/devices/claim", { token: anna.token, body: { imei: IMEI, code } })).status, 400);
		assert.equal((await h.api("POST", "/api/devices/claim", { token: anna.token, body: { imei: IMEI, code, name: "X", vehicleId: vehicle } })).status, 400);
		// Only vehicles of the user, without a tracker
		assert.equal((await h.api("POST", "/api/devices/claim", { token: bruno.token, body: { imei: IMEI, code, vehicleId: vehicle } })).status, 404);

		const live = await h.live(anna.token);
		const claim = await h.api("POST", "/api/devices/claim", { token: anna.token, body: { imei: IMEI, code, vehicleId: vehicle } });
		assert.deepEqual(claim.body, { id: vehicle, registered: true });
		assert.equal(await kind(vehicle), "tracker");
		assert.equal(await kind(free), undefined);
		await waitFor(() => live.of("access").some(message => message.deviceId === vehicle));
		live.close();

		// Disconnected: at the next connection the ACK carries the id of the vehicle
		await waitFor(() => tracker.closed !== null);
		const again = await Tracker.connect(h, IMEI);
		assert.equal(await again.hello(), vehicle);
		again.send([point(new Date(), 45.1, 9.1)]);
		await waitFor(async () => (await h.sql`SELECT 1 FROM positions WHERE device_id = ${vehicle}`).length === 1);
		await again.close();

		const detail = await device(anna, vehicle);
		assert.equal(detail.kind, "tracker");
		assert.equal(detail.imei, IMEI);
		assert.equal(detail.archived, false);
		assert.equal(detail.installations.length, 1);
		assert.equal(detail.installations[0].imei, IMEI);
		assert.equal((await h.api("GET", `/api/devices/${vehicle}/maintenance`, { token: anna.token })).body.odometerKm, 52000);
		// A vehicle with a tracker isn't fed by the phone and can't be archived
		assert.equal((await h.api("PATCH", `/api/devices/${vehicle}`, { token: anna.token, body: { archived: true } })).body.error, "not_archivable");
		// Paired already: another tracker can't go in the same vehicle
		const otherCode = h.server.ctx.secrets.pairingCode(OTHER);
		assert.equal((await h.api("POST", "/api/devices/claim", { token: anna.token, body: { imei: OTHER, code: otherCode, vehicleId: vehicle } })).body.error, "vehicle_has_tracker");
	});

	test("moved to another vehicle: the history stays, the previous vehicle can be archived", async () => {
		const from = (await h.sql<{ id: number }[]>`SELECT id FROM devices WHERE imei = ${IMEI}`)[0]!.id;
		await h.api("POST", `/api/devices/${from}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		await h.api("POST", `/api/devices/${from}/commands`, { token: anna.token, body: { type: "locate" } });

		// Only the owner, only vehicles with a tracker, a target of the owner without a tracker
		assert.equal((await h.api("POST", `/api/devices/${from}/tracker/move`, { token: bruno.token, body: { vehicle: { name: "Y" } } })).status, 403);
		assert.equal((await h.api("POST", `/api/devices/${from}/tracker/move`, { token: anna.token, body: {} })).status, 400);
		assert.equal((await h.api("POST", `/api/devices/${from}/tracker/move`, { token: anna.token, body: { vehicleId: from } })).body.error, "vehicle_has_tracker");
		const brunoCar = (await h.api("POST", "/api/vehicles", { token: bruno.token, body: { name: "Golf" } })).body.id as number;
		assert.equal((await h.api("POST", `/api/devices/${from}/tracker/move`, { token: anna.token, body: { vehicleId: brunoCar } })).status, 404);

		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		const refused = await h.api("POST", `/api/devices/${from}/tracker/move`, {
			token: await h.session(anna.id, "app", 16 * 60e3), body: { vehicle: { name: "Y" } }
		});
		assert.deepEqual([refused.status, refused.body.error], [401, "step_up_required"]);
		const moved = await h.api("POST", `/api/devices/${from}/tracker/move`, {
			token: anna.token, body: { vehicle: { name: "Ypsilon", color: "#00897B", fuelType: "petrol" }, archive: true }
		});
		assert.equal(moved.status, 200);
		const to: number = moved.body.id;
		await waitFor(() => tracker.closed !== null);
		assert.equal(await kind(from), "vehicle");
		assert.equal(await kind(to), "tracker");

		// The previous vehicle: history, odometer, shares; archived, without the pending commands
		const previous = await device(anna, from);
		assert.equal(previous.kind, "vehicle");
		assert.equal(previous.archived, true);
		assert.equal(previous.imei, "");
		assert.equal(previous.installations[0].removedAt !== null, true);
		assert.equal((await h.sql`SELECT 1 FROM positions WHERE device_id = ${from}`).length, 1);
		assert.equal((await h.api("GET", `/api/devices/${from}/maintenance`, { token: anna.token })).body.odometerKm, 52000);
		assert.equal((await h.sql`SELECT 1 FROM commands WHERE device_id = ${from} AND result IS NULL AND NOT superseded`).length, 0);
		assert.equal((await device(bruno, from)).name, "Panda");
		assert.equal((await h.api("GET", `/api/devices/${from}/commands`, { token: anna.token })).body.error, "not_a_tracker");

		// The new vehicle: same hardware, the tracker sends there
		const current = await device(anna, to);
		assert.equal(current.imei, IMEI);
		assert.equal(current.name, "Ypsilon");
		const again = await Tracker.connect(h, IMEI);
		assert.equal(await again.hello(), to);
		await again.close();

		// Archived vehicles come back from the archive; back again to the first vehicle
		assert.equal((await h.api("PATCH", `/api/devices/${from}`, { token: anna.token, body: { archived: false } })).status, 200);
		assert.equal((await device(anna, from)).archived, false);
		assert.equal((await h.api("POST", `/api/devices/${to}/tracker/move`, { token: anna.token, body: { vehicleId: from } })).body.id, from);
		assert.equal((await device(anna, from)).installations.length, 2);
	});

	test("removed: the vehicle stays without tracker, the tracker can be paired again", async () => {
		const id = (await h.sql<{ id: number }[]>`SELECT id FROM devices WHERE imei = ${IMEI}`)[0]!.id;
		assert.equal((await h.api("DELETE", `/api/devices/${id}/tracker`, { token: bruno.token })).status, 403);
		assert.equal((await h.api("DELETE", `/api/devices/${id}/tracker`, { token: anna.token })).status, 200);
		assert.equal((await h.api("DELETE", `/api/devices/${id}/tracker`, { token: anna.token })).body.error, "not_a_tracker");
		assert.equal(await kind(id), "vehicle");
		assert.equal((await h.sql`SELECT 1 FROM positions WHERE device_id = ${id}`).length, 1);
		const check = await h.api("POST", "/api/devices/claim/check", { token: bruno.token, body: { imei: IMEI, code: h.server.ctx.secrets.pairingCode(IMEI) } });
		assert.equal(check.body.available, true);
		const paired = await h.claim(bruno, IMEI, "Golf GTI");
		assert.notEqual(paired, id);
		// The new owner doesn't see the installations of the previous one
		assert.equal((await device(bruno, paired)).installations.length, 1);
		// Deleting the vehicle of a tracker frees the tracker, without history
		assert.equal((await h.api("DELETE", `/api/devices/${paired}`, { token: bruno.token })).status, 200);
		assert.equal((await h.sql`SELECT 1 FROM tracker_installations WHERE vehicle_id = ${paired}`).length, 0);
	});

	const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);
	const times = async (id: number) => (await h.sql<{ time: Date }[]>`SELECT time FROM positions WHERE device_id = ${id} ORDER BY time`).map(row => row.time.getTime());
	/** The installation of a vehicle moved back in time: began / ended these seconds ago */
	const installed = (id: number, since: number, until: number | null) => h.sql`
		UPDATE tracker_installations SET installed_at = ${secondsAgo(since)}, removed_at = ${until === null ? null : secondsAgo(until)} WHERE vehicle_id = ${id}`;

	for (const [release, imei] of [["tracker", "860000000000921"], ["device", "860000000000922"]] as const) {
		test(`a used tracker (${release} removed): the new owner sees nothing of the previous one`, async () => {
			const old = await h.claim(anna, imei, "Panda");
			const tracker = await Tracker.connect(h, imei);
			await tracker.hello();
			const first = tracker.send([point(secondsAgo(7200), 45.1, 9.1)]);
			await waitFor(() => tracker.confirmed() === first);
			await h.server.ctx.commands.create(old, "antitheft", 3600, anna.id);
			await waitFor(() => tracker.commands().length > 0);
			tracker.result(tracker.commands().at(-1)!.counter);
			await waitFor(async () => (await h.server.ctx.commands.state(old)).antitheftPausedUntil !== null);

			const path = release === "tracker" ? `/api/devices/${old}/tracker` : `/api/devices/${old}`;
			assert.equal((await h.api("DELETE", path, { token: anna.token })).status, 200);
			await installed(old, 86400, 3000);
			await tracker.close();

			// Still on without an owner: confirmed, or it would send them forever, and not kept
			const free = await Tracker.connect(h, imei);
			const freeId = await free.hello();
			const unowned = secondsAgo(60);
			const between = free.send([point(unowned, 45.2, 9.2)]);
			await waitFor(() => free.confirmed() === between);
			assert.equal((await times(freeId)).includes(unowned.getTime()), false);
			// Rows of a version before this one
			await h.sql`INSERT INTO positions (time, device_id, lat, lon, status) VALUES (now() - interval '50 seconds', ${freeId}, 45.3, 9.3, 0)`;
			await h.sql`UPDATE devices SET car_alarm_since = now() WHERE id = ${freeId}`;

			const paired = await h.claim(bruno, imei, "Golf", true);
			assert.deepEqual(await times(paired), []);
			const detail = await device(bruno, paired);
			assert.deepEqual([detail.lastPosition, detail.carAlarmSince ?? null], [null, null]);
			// The pause left by Anna ends: the only command Bruno sees
			await waitFor(() => free.commands().some(item => item.commands.some(command => command.id === COMMAND.ANTITHEFT && command.seconds === 0)));
			assert.deepEqual((await h.server.ctx.commands.recent(paired)).map(command => command.payload), [[{ id: COMMAND.ANTITHEFT, until: 0 }]]);

			// The points kept in the garage arrive now, with an impact: to the car of Anna, or to nobody
			const garage = secondsAgo(4000);
			const queue = free.send([point(garage, 45.1, 9.1, { events: EVENT.CRASH }), point(secondsAgo(40), 45.1, 9.1), point(secondsAgo(-1), 45.5, 9.5, { status: STATUS.ALARM })]);
			await waitFor(() => free.confirmed() === queue);
			assert.equal((await times(paired)).length, 1);
			assert.equal((await h.sql`SELECT 1 FROM notifications WHERE user_id = ${bruno.id} AND kind = 'crash'`).length, 0);
			assert.equal((await times(old)).includes(garage.getTime()) || release === "device", true);
			await free.close();
		});
	}

	test("moved between two cars: the points kept go to the car of then, the pause is shown and ended", async () => {
		const imei = "860000000000923";
		const from = await h.claim(anna, imei, "Uno");
		const to = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Due" } })).body.id as number;
		const tracker = await Tracker.connect(h, imei);
		await tracker.hello();
		await h.server.ctx.commands.create(from, "antitheft", 3600, anna.id);
		await waitFor(() => tracker.commands().length > 0);
		tracker.result(tracker.commands().at(-1)!.counter);
		await waitFor(async () => (await device(anna, from)).antitheftPausedUntil !== null);

		assert.equal((await h.api("POST", `/api/devices/${from}/tracker/move`, { token: anna.token, body: { vehicleId: to } })).status, 200);
		assert.notEqual((await device(anna, to)).antitheftPausedUntil, null);
		await installed(from, 86400, 600);
		await installed(to, 600, null);
		await waitFor(() => tracker.closed !== null);

		const again = await Tracker.connect(h, imei);
		assert.equal(await again.hello(), to);
		await waitFor(() => again.commands().length === 1);
		assert.deepEqual(again.commands()[0]!.commands, [{ id: COMMAND.ANTITHEFT, seconds: 0 }]);
		again.result(again.commands()[0]!.counter);
		await waitFor(async () => (await device(anna, to)).antitheftPausedUntil === null);

		// One frame with a siren in the old car and the drive of the new one
		const siren = secondsAgo(3000), drive = secondsAgo(300);
		const counter = again.send([point(siren, 45.1, 9.1, { status: STATUS.ALARM, events: EVENT.CAR_ALARM }), point(drive, 45.2, 9.2)]);
		await waitFor(() => again.confirmed() === counter);
		assert.deepEqual([await times(from), await times(to)], [[siren.getTime()], [drive.getTime()]]);
		await waitFor(async () => (await h.sql`SELECT 1 FROM notifications WHERE device_id = ${from} AND kind = 'car_alarm'`).length === 1);
		// No alarm in progress on a car without the tracker: its end would never come
		assert.equal((await h.sql<{ since: Date | null }[]>`SELECT car_alarm_since AS since FROM devices WHERE id = ${from}`)[0]!.since, null);
		await again.close();
	});

	test("a share shows nothing of what happened before it, from the queue of the tracker either", async () => {
		const imei = "860000000000924";
		const car = await h.claim(anna, imei, "Tre");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		const area = await h.api("POST", `/api/devices/${car}/geofences`, { token: bruno.token, body: { name: "Casa", lat: 45.1, lon: 9.1, radius: 300, notifyExit: true } });
		assert.equal(area.status, 200, JSON.stringify(area.body));
		const live = await h.live(bruno.token), annaLive = await h.live(anna.token);
		const tracker = await Tracker.connect(h, imei);
		await tracker.hello();
		const events = EVENT.CRASH | EVENT.CAR_ALARM;
		const old = tracker.send([point(secondsAgo(900), 45.1, 9.1, { events }), point(secondsAgo(890), 45.3, 9.3)]);
		await waitFor(() => tracker.confirmed() === old);
		await waitFor(() => annaLive.of("position").length === 2);
		const now = tracker.send([point(secondsAgo(-1), 45.1, 9.1, { events, status: STATUS.ALARM })]);
		await waitFor(() => tracker.confirmed() === now);
		await waitFor(() => live.of("position").length > 0);
		assert.deepEqual(live.of("position").map(message => message.position.lat), [45.1]);
		const told = (await h.sql<{ kind: string; time: string }[]>`
			SELECT kind, data ->> 'time' AS time FROM notifications WHERE user_id = ${bruno.id} AND device_id = ${car} ORDER BY kind`);
		assert.deepEqual(told.map(row => row.kind), ["car_alarm", "crash", "geofence_enter"]);
		assert.ok(told.every(row => Date.parse(row.time) > Date.now() - 60e3));
		live.close();
		annaLive.close();
		await tracker.close();

		const since = new Date(Date.now() - 3 * 86400e3);
		assert.equal(canSee({ role: "viewer", since }, new Date(Date.now() - 23 * 3600e3)), true);
		assert.equal(canSee({ role: "viewer", since }, new Date(Date.now() - 25 * 3600e3)), false);
		assert.equal(canSee({ role: "owner", since }, new Date(0)), true);
	});
});
