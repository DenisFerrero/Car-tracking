import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { EVENT, FEATURE, STATUS } from "../protocol/protocol.ts";
import { carAlarmKinds, kindsOfEvents } from "../services/notifier.ts";
import { channelOf, targetRoute } from "../services/push.ts";
import { Harness, SKIP, Tracker, point, waitFor } from "../test/harness.ts";
import type { Live, User } from "../test/harness.ts";

// Car's own anti-theft wired to the tracker: the HELLO tells it, its points carry the start and
// the end of every alarm. Never silenced for the owner, the viewers can turn it off.

test("events of the car alarm: notifications, channel and page", () => {
	assert.deepEqual(carAlarmKinds(EVENT.CAR_ALARM | EVENT.MOTION), ["car_alarm"]);
	assert.deepEqual(carAlarmKinds(EVENT.CAR_ALARM | EVENT.CAR_ALARM_END), ["car_alarm", "car_alarm_end"]);
	assert.deepEqual(carAlarmKinds(EVENT.MOTION), []);
	// More specific than the motion and the tilt that come with it, not than a power cut
	assert.deepEqual(kindsOfEvents(EVENT.CAR_ALARM | EVENT.MOTION | EVENT.TILT), []);
	assert.deepEqual(kindsOfEvents(EVENT.CAR_ALARM | EVENT.POWER_LOST | EVENT.LOW_BATTERY), ["power_lost", "low_battery"]);
	assert.deepEqual(kindsOfEvents(EVENT.MOTION | EVENT.TILT), ["tilt"]);
	assert.deepEqual([channelOf("car_alarm"), channelOf("car_alarm_end")], ["car_alarm", "info"]);
	const data = { device: "Panda", time: "" };
	assert.equal(targetRoute("car_alarm", 4, data, true), "/devices/4?tab=0");
	assert.equal(targetRoute("car_alarm_end", 4, data, true), "/devices/4?tab=0");
});

describe("car alarm", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let tracker: Tracker;
	let car: number;
	let annaLive: Live;
	let brunoLive: Live;
	const IMEI = "860000000000501";
	const PLAIN = "860000000000502";
	const notices = (live: Live, kind: string) => live.of("notification").filter(item => item.notification.kind === kind);
	const device = async (user: User, id = car) => (await h.api("GET", `/api/devices/${id}`, { token: user.token })).body;
	// The points carry whole seconds
	const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
		car = await h.claim(anna, IMEI, "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		await h.sharedSince(car);
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello("3.1.0", FEATURE.CAR_ALARM);
		annaLive = await h.live(anna.token);
		brunoLive = await h.live(bruno.token);
	});
	after(async () => {
		annaLive?.close();
		brunoLive?.close();
		await tracker?.close();
		await h?.close();
	});

	test("the HELLO tells the input: shown to the owner and to the viewers, not on the other trackers", async () => {
		const owner = await device(anna);
		assert.deepEqual([owner.carAlarmInput, owner.carAlarmSince, owner.carAlarmNotify], [true, null, undefined]);
		assert.deepEqual(owner.carAlarms, { last30Days: 0, last: null });
		const viewer = await device(bruno);
		assert.deepEqual([viewer.carAlarmInput, viewer.carAlarmSince, viewer.carAlarmNotify, viewer.carAlarms], [true, null, true, undefined]);

		const plainId = await h.claim(anna, PLAIN, "Punto");
		const plain = await Tracker.connect(h, PLAIN);
		await plain.hello();
		const other = await device(anna, plainId);
		assert.deepEqual([other.carAlarmInput, other.carAlarms], [undefined, undefined]);
		await plain.close();
	});

	test("an alarm: the owner always, the viewers by their choice; the state until its end", async () => {
		// The owner turned every alarm of the tracker off: the car alarm is not among them
		assert.equal((await h.api("PUT", `/api/devices/${car}/notification-settings`, { token: anna.token, body: { kinds: [] } })).status, 200);
		const start = secondsAgo(60);
		const counter = tracker.send([point(start, 45.07, 7.68, { status: STATUS.ALARM, events: EVENT.CAR_ALARM | EVENT.MOTION })]);
		await waitFor(() => tracker.confirmed() === counter);
		await waitFor(() => notices(annaLive, "car_alarm").length === 1 && notices(brunoLive, "car_alarm").length === 1);
		assert.equal(notices(annaLive, "motion").length, 0);
		assert.deepEqual(annaLive.of("car_alarm").at(-1), { type: "car_alarm", deviceId: car, since: start.toISOString() });
		assert.deepEqual(brunoLive.of("car_alarm").at(-1), { type: "car_alarm", deviceId: car, since: start.toISOString() });
		assert.equal((await device(anna)).carAlarmSince, start.toISOString());
		assert.equal((await device(bruno)).carAlarmSince, start.toISOString());
		// The events stay with the owner
		assert.equal(brunoLive.of("position").at(-1)!.position.events, undefined);

		// A late point of the same alarm (offline spool) doesn't move the start back
		const late = tracker.send([point(new Date(start.getTime() - 30e3), 45.07, 7.68, { status: STATUS.ALARM, events: EVENT.CAR_ALARM })]);
		await waitFor(() => tracker.confirmed() === late);
		assert.equal((await device(anna)).carAlarmSince, start.toISOString());

		// Bruno turns it off: a recent login; the owner can't
		const old = await h.session(bruno.id, "app", 16 * 60e3);
		const refused = await h.api("PATCH", `/api/devices/${car}/alerts`, { token: old, body: { carAlarm: false } });
		assert.deepEqual([refused.status, refused.body.error], [401, "step_up_required"]);
		const off = await h.api("PATCH", `/api/devices/${car}/alerts`, { token: bruno.token, body: { carAlarm: false } });
		assert.deepEqual(off.body, { stopAlertHours: null, speedAlert: null, usageSchedule: null, carAlarmNotify: false });
		assert.equal((await device(bruno)).carAlarmNotify, false);
		const owner = await h.api("PATCH", `/api/devices/${car}/alerts`, { token: anna.token, body: { carAlarm: false } });
		assert.equal(owner.body.error, "not_a_shared_tracker");

		// The end: the owner only now, the state cleared for both
		const end = secondsAgo(10);
		const ended = tracker.send([point(end, 45.07, 7.68, { status: STATUS.ALARM, events: EVENT.CAR_ALARM_END })]);
		await waitFor(() => tracker.confirmed() === ended);
		await waitFor(() => notices(annaLive, "car_alarm_end").length === 1);
		await waitFor(() => brunoLive.of("car_alarm").at(-1)!.since === null);
		assert.equal(notices(brunoLive, "car_alarm_end").length, 0);
		assert.equal((await device(anna)).carAlarmSince, null);
		const stats = (await device(anna)).carAlarms;
		assert.deepEqual([stats.last30Days, stats.last], [2, start.toISOString()]);

		// On again, without a recent login
		const on = await h.api("PATCH", `/api/devices/${car}/alerts`, { token: old, body: { carAlarm: true } });
		assert.equal(on.body.carAlarmNotify, true);
	});

	test("an alarm without its end is no longer in progress after an hour", async () => {
		await h.sql`UPDATE devices SET car_alarm_since = now() - interval '2 hours' WHERE id = ${car}`;
		assert.equal((await device(anna)).carAlarmSince, null);
		await h.sql`UPDATE devices SET car_alarm_since = NULL WHERE id = ${car}`;
	});
});
