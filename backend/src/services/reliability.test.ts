import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import pino from "pino";
import type { FastifyBaseLogger } from "fastify";
import { loadConfig } from "../config.ts";
import { ProxyTrust } from "../http/proxy.ts";
import { STATUS } from "../protocol/protocol.ts";
import { androidPush, expireShares, runJobs } from "../server.ts";
import { Harness, SKIP, Tracker, point, sleep, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";
import { splitTrips, toLogbook, tripsOfHistory } from "./analytics.ts";
import type { TrackPoint, Trip } from "./analytics.ts";
import { updateDailyStats } from "./daily.ts";
import { parseWeeklyPrices } from "./fuel.ts";
import { Hub } from "./hub.ts";
import { parseStations } from "./stations.ts";
import { Notifier } from "./notifier.ts";
import { runParkings } from "./parking.ts";
import { sendMonthlySummaries } from "./summary.ts";
import { checkVehicles } from "./vehicle.ts";

// What must survive an error, a stop of the server or requests sent together: totals of the car,
// notifications of the jobs, limits, shares

const DAY = 86400e3;
const MINUTE = 60e3;
const iso = (time: number) => new Date(time).toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" });
const noon = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).setUTCHours(11, 0, 0, 0);

describe("reliability", { skip: SKIP }, () => {
	let h: Harness, anna: User, bruno: User, count = 0;

	/** minutes at 33 km/h, a point a minute */
	const trip = (id: number, start: number, minutes = 30) => h.sql`INSERT INTO positions ${h.sql(Array.from({ length: minutes + 1 }, (_, i) => ({
		time: new Date(start + i * MINUTE), device_id: id, lat: 45 + i * 0.005, lon: 9, speed: i === minutes ? 0 : 33,
		status: i === minutes ? STATUS.ENGINE_OFF : 0, stale: false, events: 0 })))}`;
	const day = (id: number, date: string, km: number) => h.sql`
		INSERT INTO daily_stats (device_id, day, distance_km, business_km, personal_km, driving_min, trips, max_speed, traffic_bytes, alarms)
		VALUES (${id}, ${date}, ${km}, 0, 0, 60, 1, 90, 0, 0) ON CONFLICT (device_id, day) DO UPDATE SET distance_km = excluded.distance_km`;
	async function car (user: User, odometerDay: string, base = 10000): Promise<number> {
		const [row] = await h.sql<{ id: number }[]>`
			INSERT INTO devices (kind, imei, name, registered_at, last_seen_at, odometer_base, odometer_day)
			VALUES ('tracker', ${`86000000000${7000 + count++}`}, 'Car', now(), now(), ${base}, ${odometerDay}) RETURNING id`;
		await h.sql`INSERT INTO device_users (device_id, user_id, role) VALUES (${row!.id}, ${user.id}, 'owner')`;
		return row!.id;
	}
	const get = async (url: string) => (await h.api("GET", url, { token: anna.token })).body;
	const odometer = async (id: number) => (await get(`/api/devices/${id}/maintenance`)).odometerKm as number;
	const told = async (kind: string, id: number) => (await h.sql`SELECT 1 FROM notifications WHERE kind = ${kind} AND device_id = ${id}`).length;
	/** The first notification written fails, as with the database away for a moment */
	async function failingOnce (work: () => Promise<unknown>): Promise<void> {
		await h.sql.unsafe(`CREATE SEQUENCE fail_n; CREATE FUNCTION fail_once () RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN IF nextval('fail_n') = 1 THEN RAISE EXCEPTION 'connection refused'; END IF; RETURN NEW; END $$;
			CREATE TRIGGER fail_once BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_once()`);
		try {
			for (let i = 0; i < 3; i++) await work().catch(() => {});
			assert.notEqual((await h.sql<{ last_value: string }[]>`SELECT last_value FROM fail_n`)[0]!.last_value, "1");
		} finally {
			await h.sql.unsafe("DROP TRIGGER fail_once ON notifications; DROP FUNCTION fail_once; DROP SEQUENCE fail_n");
		}
	}

	before(async () => {
		h = await Harness.start({}, true, { ackIntervalMs: 0 });
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
	});
	after(async () => { await h?.close(); });

	test("odometer: old days removed, tracker moved, yesterday before the job", async () => {
		const old = await car(anna, iso(noon(1200)));
		await day(old, iso(noon(1105)), 5000);
		await day(old, iso(noon(1000)), 3000);
		assert.equal(await odometer(old), 18000);
		await updateDailyStats(h.server.ctx);
		assert.equal((await h.sql`SELECT 1 FROM daily_stats WHERE device_id = ${old} AND distance_km = 5000`).length, 0);
		assert.equal(await odometer(old), 18000);

		// Yesterday, not stored yet, is already in the odometer; once stored it isn't counted twice
		const moved = await car(anna, iso(noon(5)));
		await trip(moved, noon(1));
		assert.equal(await odometer(moved), 10017);
		// The tracker leaves the car before the job: its last day is summarized all the same
		assert.equal((await h.api("POST", `/api/devices/${moved}/tracker/move`, { token: anna.token, body: { vehicle: { name: "New" } } })).status, 200);
		await updateDailyStats(h.server.ctx);
		assert.equal((await h.sql`SELECT 1 FROM daily_stats WHERE device_id = ${moved} AND distance_km > 16`).length, 1);
		assert.equal(await odometer(moved), 10017);
	});

	test("late days taken by a job that didn't end are summarized by the next one", async () => {
		const id = await car(anna, iso(noon(20)));
		const km = async () => (await h.sql<{ km: number }[]>`SELECT distance_km AS km FROM daily_stats WHERE device_id = ${id} AND day = ${iso(noon(10))}`)[0]!.km;
		await trip(id, noon(10));
		await updateDailyStats(h.server.ctx);
		const single = await km();
		await trip(id, noon(10) + 3 * 3600e3);
		// The mark was taken, then the server stopped
		await h.sql`INSERT INTO daily_running (device_id, since) SELECT device_id, since FROM daily_pending`;
		await h.sql`DELETE FROM daily_pending`;
		await updateDailyStats(h.server.ctx);
		assert.ok(Math.abs(await km() - 2 * single) < 0.1);
		assert.equal((await h.sql`SELECT 1 FROM daily_running`).length, 0);
	});

	test("the first tracker on a car followed by the phone doesn't cut the trips already made", async () => {
		const { id } = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Punto", color: "#FF5722" } })).body;
		const start = noon(2);
		// A minute at a traffic light every six
		await h.sql`INSERT INTO positions ${h.sql(Array.from({ length: 31 }, (_, i) => ({ time: new Date(start + i * MINUTE), device_id: id,
			lat: 45 + i * 0.005, lon: 9, speed: i % 6 === 0 && i > 0 ? 0 : 33, status: i % 6 === 0 && i > 0 ? STATUS.ENGINE_OFF : 0, stale: false, events: 0 })))}`;
		const trips = async () => (await get(`/api/devices/${id}/trips?from=${new Date(start - 3600e3).toISOString()}&to=${new Date(start + 7200e3).toISOString()}`));
		const before = await trips();
		assert.equal(before.trips.length, 1);
		assert.equal(before.energyUnit, "l");
		const imei = "860000000007999";
		const claim = await h.api("POST", "/api/devices/claim", { token: anna.token, body: { imei, code: h.server.ctx.secrets.pairingCode(imei), vehicleId: id } });
		assert.equal(claim.status, 200, JSON.stringify(claim.body));
		assert.deepEqual((await trips()).trips, before.trips);
	});

	test("trips: each point with the rule of what recorded it; a long pause without positions stays linear", () => {
		const at = (i: number, speed: number, extra: Partial<TrackPoint> = {}): TrackPoint => ({ time: new Date(i * MINUTE), lat: 45 + i * 0.005, lon: 9, speed,
			status: speed ? 0 : STATUS.ENGINE_OFF, stale: false, events: 0, ...extra }) as TrackPoint;
		const points = Array.from({ length: 31 }, (_, i) => at(i, i % 6 === 0 && i > 0 ? 0 : 33));
		const always = tripsOfHistory("tracker", points, null).length;
		assert.ok(always > 1);
		assert.equal(tripsOfHistory("tracker", points, []).length, 1);
		assert.equal(tripsOfHistory("vehicle", points, [{ since: new Date(0), until: null }]).length, always);
		assert.equal(tripsOfHistory("tracker", points, [{ since: new Date(100 * MINUTE), until: null }]).length, 1);

		const blind = Array.from({ length: 60_000 }, (_, i) => ({ ...at(0, 33), time: new Date(i * 1000), lat: i < 2 ? 45 : null, lon: i < 2 ? 9 : null }) as TrackPoint);
		const started = performance.now();
		splitTrips(blind);
		assert.ok(performance.now() - started < 2000);
	});

	test("monthly summary, offline, parking: an error loses no notification, for nobody", async () => {
		const month = iso(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 0));
		const cars = [await car(anna, month), await car(bruno, month)];
		for (const id of cars) await day(id, month, 50);
		await h.sql`UPDATE users SET monthly_summary = true`;
		const when = new Date();
		when.setUTCHours(12);
		await failingOnce(() => sendMonthlySummaries(h.server.ctx, when));
		assert.deepEqual((await h.sql<{ user_id: number }[]>`SELECT user_id FROM notifications WHERE kind = 'monthly_summary' ORDER BY user_id`)
			.map(row => row.user_id), [anna.id, bruno.id]);

		await h.sql`UPDATE devices SET last_seen_at = now() - interval '90 days', offline_notified = false WHERE id = ANY (${cars})`;
		await failingOnce(() => runJobs(h.server.ctx));
		assert.deepEqual([await told("offline", cars[0]!), await told("offline", cars[1]!)], [1, 1]);

		const park = (id: number, user: User, left: string) => h.sql`
			INSERT INTO parkings (device_id, user_id, lat, lon, started_at, expires_at, remind_minutes, note)
			VALUES (${id}, ${user.id}, 45, 9, now() - interval '1 hour', now() + ${left}::interval, 10, '')`;
		await park(cars[0]!, anna, "5 minutes");
		await park(cars[1]!, bruno, "-1 minute");
		await failingOnce(() => runParkings(h.server.ctx));
		assert.deepEqual([await told("parking_reminder", cars[0]!), await told("parking_expired", cars[1]!)], [1, 1]);
	});

	test("deadline in km: told once while the pace changes, again after a new date or odometer", async () => {
		const id = await car(anna, iso(noon(100)), 0);
		const fill = async (quiet: number) => {
			for (let ago = 1; ago <= 90; ago++) await day(id, iso(noon(ago)), ago <= quiet ? 0 : 40);
			await h.sql`UPDATE devices SET odometer_base = ${quiet * 40} WHERE id = ${id}`;
			await checkVehicles(h.server.ctx);
		};
		const [row] = await h.sql<{ id: number }[]>`
			INSERT INTO maintenance (device_id, kind, title, due_km, remind_days, remind_km) VALUES (${id}, 'service', 'Service', 4800, 30, 500) RETURNING id`;
		for (const quiet of [0, 60, 0, 60, 0]) await fill(quiet);
		assert.equal(await told("maintenance", id), 1);
		const change = (body: object) => h.api("PATCH", `/api/maintenance/${row!.id}`, { token: anna.token, body });
		const stage = async () => (await h.sql<{ stage: number }[]>`SELECT notified_stage AS stage FROM maintenance WHERE id = ${row!.id}`)[0]!.stage;
		assert.equal((await change({ title: "Big service" })).status, 200);
		assert.equal(await stage(), 1);
		assert.equal((await change({ dueKm: 4700 })).status, 200);
		assert.equal(await stage(), 0);
		await checkVehicles(h.server.ctx);
		assert.equal(await told("maintenance", id), 2);
		// The odometer was wrong: far from the deadline, it will be told again
		assert.equal((await h.api("PUT", `/api/devices/${id}/odometer`, { token: anna.token, body: { km: 100 } })).status, 200);
		assert.equal(await stage(), 0);
	});

	test("refuels: the last consumption is the one of the last full tank", async () => {
		const id = await car(anna, iso(Date.now()));
		for (const [ago, litres, km] of [[60, 40, 10000], [40, 25, 10500], [20, 40, 11000]] as const) {
			assert.equal((await h.api("POST", `/api/devices/${id}/refuels`, { token: anna.token, body: { day: iso(noon(ago)), litres, cost: 50, odometerKm: km } })).status, 200);
		}
		const { refuels, summary } = await get(`/api/devices/${id}/refuels`);
		assert.deepEqual([refuels[0].consumption, summary.lastConsumption], [8, 8]);
	});

	test("driver: only of the trips with their phone, for a viewer since the share", async () => {
		const id = await car(anna, iso(noon(5)));
		await h.api("POST", `/api/devices/${id}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		const start = Math.floor((Date.now() - 2 * DAY) / MINUTE) * MINUTE;
		for (const offset of [0, 60, 120]) await trip(id, start + offset * MINUTE, 20);
		const fixes = (from: number) => Array.from({ length: 21 }, (_, i) => ({ time: new Date(from + i * MINUTE).toISOString(), lat: 45 + i * 0.005, lon: 9, accuracy: 5, speed: 33, vehicleId: id }));
		const drivers = async () => (await get(`/api/devices/${id}/trips?from=${new Date(start - MINUTE).toISOString()}&to=${new Date(start + 200 * MINUTE).toISOString()}`))
			.trips.map((item: { driver: { name: string } | null }) => item.driver?.name ?? null);
		const send = async (user: User, positions: object[]) => {
			const { uploadToken } = (await h.api("POST", "/api/phones", { token: user.token, body: { name: "Phone" } })).body;
			assert.equal((await h.api("POST", "/api/phones/positions", { token: uploadToken, body: { positions } })).status, 200);
		};
		await send(bruno, fixes(start + 60 * MINUTE));
		assert.deepEqual(await drivers(), [null, null, null]);
		await send(anna, [...fixes(start), ...fixes(start + 120 * MINUTE)]);
		assert.deepEqual(await drivers(), ["Anna", null, "Anna"]);
	});

	test("parking proposed once, also after a restart of the server", async () => {
		const imei = "860000000014001";
		const id = await h.claim(anna, imei);
		await h.sql`UPDATE devices SET parking_prompt = true WHERE id = ${id}`;
		const time = new Date(Math.floor(Date.now() / 1000) * 1000);
		for (let i = 0; i < 2; i++) {
			const tracker = await Tracker.connect(h, imei);
			await tracker.hello();
			const counter = tracker.send([point(time, 45, 9, { speed: 0, status: STATUS.ENGINE_OFF })]);
			await waitFor(() => tracker.confirmed() >= counter);
			await tracker.close();
		}
		const fresh = await import("./parking.ts?restarted" as string);
		await fresh.promptParking(h.server.ctx, id, [{ time, status: STATUS.ENGINE_OFF, lat: 45, lon: 9 }]);
		assert.equal(await told("parking_prompt", id), 1);
	});

	test("limits also with requests sent together", async () => {
		const id = await car(anna, iso(noon(5)));
		const links = await Promise.all(Array.from({ length: 12 }, () => h.api("POST", `/api/devices/${id}/links`, { token: anna.token, body: { hours: 1 } })));
		assert.equal(links.filter(item => item.status === 200).length, 5);
		const areas = await Promise.all(Array.from({ length: 26 }, (_, n) =>
			h.api("POST", `/api/devices/${id}/geofences`, { token: anna.token, body: { name: `a${n}`, lat: 45, lon: 9, radius: 200, notifyExit: true } })));
		assert.equal(areas.filter(item => item.status === 200).length, 20);
		assert.equal((await h.sql`SELECT 1 FROM geofences WHERE device_id = ${id}`).length, 20);
	});

	test("share ended: all of it or nothing", async () => {
		const id = await car(anna, iso(noon(5)));
		await h.api("POST", `/api/devices/${id}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		await h.api("POST", `/api/devices/${id}/geofences`, { token: bruno.token, body: { name: "B", lat: 45, lon: 9, radius: 200, notifyExit: true } });
		await h.sql`UPDATE device_users SET expires_at = now() - interval '1 second' WHERE device_id = ${id} AND role = 'viewer'`;
		const left = async () => [(await h.sql`SELECT 1 FROM device_users WHERE device_id = ${id}`).length, (await h.sql`SELECT 1 FROM geofences WHERE device_id = ${id}`).length];
		await h.sql.unsafe(`CREATE FUNCTION fail_area () RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection refused'; END $$;
			CREATE TRIGGER fail_area BEFORE DELETE ON geofences FOR EACH ROW EXECUTE FUNCTION fail_area()`);
		try {
			await assert.rejects(expireShares(h.server.ctx), /connection refused/);
		} finally {
			await h.sql.unsafe("DROP TRIGGER fail_area ON geofences; DROP FUNCTION fail_area");
		}
		assert.deepEqual(await left(), [2, 1]);
		await expireShares(h.server.ctx);
		assert.deepEqual(await left(), [1, 0]);
	});

	test("realtime: a share revoked while the connection reads its devices shows nothing", async () => {
		const id = await car(anna, iso(noon(5)));
		await h.api("POST", `/api/devices/${id}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		let release = () => {}, read = false, first = true;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const slow = new Proxy(h.sql, {
			apply (target, self, args) {
				const query = Reflect.apply(target as never, self, args) as Promise<unknown>;
				if (!first) return query;
				first = false;
				return (async () => {
					const rows = await query;
					read = true;
					await gate;
					return rows;
				})();
			}
		});
		const { ctx } = h.server;
		const hub = new Hub(slow as never, ctx.log, ctx.commands, async () => new Set() as never);
		const sent: { type: string }[] = [];
		const socket = { readyState: 1, OPEN: 1, bufferedAmount: 0, on () {}, send (text: string) { sent.push(JSON.parse(text)); }, close () {}, terminate () {}, ping () {} };
		const attached = hub.attach(socket as never, { user: { id: bruno.id }, tokenHash: Buffer.alloc(32) } as never);
		await waitFor(() => read);
		await h.api("DELETE", `/api/devices/${id}/shares/${bruno.id}`, { token: anna.token });
		await hub.refreshUser(bruno.id);
		release();
		await attached;
		hub.toDevice(id, { type: "position" } as never, { type: "position" } as never);
		await sleep(20);
		await hub.close();
		assert.equal(sent.filter(item => item.type === "position").length, 0);
	});

	test("export: the hardware of the own devices only", async () => {
		const id = await car(anna, iso(noon(5)));
		await h.api("POST", `/api/devices/${id}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		const exported = async (user: User) => (await h.api("GET", "/api/account/export", { token: user.token })).body.devices.find((item: { id: number }) => item.id === id);
		const [own, shared] = [await exported(anna), await exported(bruno)];
		assert.ok(own.imei && own.registeredAt);
		assert.deepEqual([shared.name, shared.imei, shared.manufacturer, shared.model, shared.firmware, shared.registeredAt], ["Car", null, null, null, null, null]);
	});

	test("addresses of the places visited are removed with the device", async () => {
		const id = await car(anna, iso(noon(5)));
		await trip(id, noon(1), 2);
		await h.sql`INSERT INTO places (lat_e4, lon_e4, locale, label, resolved_at) VALUES (450050, 90000, 'it', 'Via Roma', now()), (400000, 90000, 'it', 'Elsewhere', now())`;
		assert.equal((await h.api("DELETE", `/api/devices/${id}`, { token: anna.token })).status, 200);
		assert.deepEqual((await h.sql<{ label: string }[]>`SELECT label FROM places WHERE label IN ('Via Roma', 'Elsewhere')`).map(row => row.label), ["Elsewhere"]);
	});

	test("a NUL character is refused as invalid input", async () => {
		const result = await h.api("PATCH", "/api/account", { token: anna.token, body: { name: "An\0na" } });
		assert.deepEqual([result.status, result.body.error], [400, "validation"]);
	});

	test("files of the ministries: repeated rows, dates in the future, a file cut short", async () => {
		const now = Date.parse("2026-12-20T00:00:00Z");
		const weeks = parseWeeklyPrices(`DATA_RILEVAZIONE,BENZINA,GASOLIO_AUTO,GPL
2062-12-15,"1.900,0","1.800,0","800,0"
2026-02-31,"1.900,0","1.800,0","800,0"
2026-12-07,"1.700,0","1.600,0","700,0"
2026-12-07,"1.710,0","1.600,0","700,0"`, now);
		assert.deepEqual(weeks.map(item => [item.week, item.prices.petrol]), [["2026-12-07", 1.71]]);

		const row = (id: number, name: string) => `${id}|G|B|Stradale|${name}|I|C|TO|45.07|7.68`;
		const { stations } = parseStations(["Estrazione del 2026-12-20", "h", row(1, "A"), row(2, "B\0C"), row(2, "D\0E")].join("\n"));
		assert.deepEqual(stations.map(item => [item.id, item.name]), [[1, "A"], [2, "D E"]]);
	});

	test("trip log: what people write is never a formula", () => {
		const base = { startLat: -45, startLon: 9, endLat: 45.1, endLon: 9, distanceKm: 11, durationMin: 30 };
		const trips = ["=1+1", "+1", "-1", "@A1", "\t=1", "\r=1"].map((note, i) => ({ note, trip: { ...base, start: new Date(noon(i + 1)), end: new Date(noon(i + 1) + 1800e3) } as unknown as Trip }));
		const rows = toLogbook(trips.map(item => item.trip), trips.map(item => ({ start: item.trip.start, purpose: "business" as const, note: item.note })), "it", "Europe/Rome").split("\r\n").slice(1, 7);
		for (const { note } of trips) assert.ok(rows.some(row => row.endsWith(`;'${note}`) || row.endsWith(`;"'${note}"`)), JSON.stringify(note));
		// Coordinates, also negative, stay as they are
		assert.ok(rows.every(row => row.includes(";-45.00000 9.00000;")));
	});

	test("a broken file of Firebase turns off the pushes of Android, not the server", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-fcm-"));
		const lines: string[] = [];
		const log = pino({ level: "info" }, { write: (line: string) => { lines.push(line); } }) as unknown as FastifyBaseLogger;
		try {
			const config = { ...h.server.ctx.config, FCM_SERVICE_ACCOUNT: '{"private_key": "very-secret', FCM_APP: "{}" };
			assert.equal(androidPush(config, log), null);
			assert.equal(lines.length, 2);
			assert.ok(!lines.join("").includes("very-secret"));
			assert.equal(androidPush({ ...config, FCM_APP: "" }, log), null);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("proxies trusted by network, address and name", async () => {
		const lines: string[] = [];
		const log = pino({ level: "info" }, { write: (line: string) => { lines.push(line); } }) as unknown as FastifyBaseLogger;
		let addresses: string[] | null = null;
		const resolve = async () => {
			if (!addresses) throw new Error("ENOTFOUND");
			return addresses;
		};
		const trust = new ProxyTrust("loopback, 192.0.2.7,2001:db8::/32,traefik", log, resolve);
		await trust.start();
		assert.equal(lines.length, 1);
		// Not found yet: the private networks
		assert.deepEqual(["127.0.0.1", "192.0.2.7", "2001:db8::1", "172.18.0.9", "198.51.100.1", "x"].map(ip => trust.trusts(ip)), [true, true, true, true, false, false]);
		addresses = ["172.18.0.2"];
		await trust.refresh();
		assert.deepEqual(["::ffff:172.18.0.2", "172.18.0.9"].map(ip => trust.trusts(ip)), [true, false]);
		// The name server away for a moment: the address of before
		addresses = null;
		await trust.refresh();
		assert.equal(trust.trusts("172.18.0.2"), true);
		trust.close();
		assert.equal(new ProxyTrust("true", log).trusts("198.51.100.1"), true);
		assert.equal(new ProxyTrust("false", log).trusts("127.0.0.1"), false);
		await new ProxyTrust("loopback", log).start();
		assert.equal(loadConfig({ DATABASE_URL: "postgres://x", CRYPTO_MASTER_KEY: "k".repeat(40), PUBLIC_URL: "http://localhost", OIDC_ISSUER: "http://localhost", OIDC_CLIENT_SECRET: "s".repeat(40) }).TRUST_PROXY, "loopback,uniquelocal");
	});

	test("tracker back online: commands reach it although the notification fails; HELLO read late", async () => {
		const imei = "353918057481527";
		const id = await h.claim(anna, imei);
		await h.sql`UPDATE devices SET offline_notified = true WHERE id = ${id}`;
		const failing = mock.method(Notifier.prototype, "notifyDevice", () => Promise.reject(new Error("connection refused")));
		const tracker = await Tracker.connect(h, imei);
		try {
			await tracker.hello();
			await waitFor(() => failing.mock.callCount() === 1);
		} finally {
			failing.mock.restore();
		}
		await h.api("POST", `/api/devices/${id}/commands`, { token: anna.token, body: { type: "locate" } });
		await waitFor(() => tracker.commands().length > 0);
		await tracker.close();

		// The server stands still past the time of the HELLO, already sent
		const quick = await Harness.start({}, false, { helloMs: 600 });
		try {
			const late = await Tracker.connect(quick, imei);
			await sleep(20);
			late.sendHello();
			const end = Date.now() + 1300;
			while (Date.now() < end);
			await sleep(300);
			assert.equal(late.closed, null);
			await late.close();
		} finally {
			await quick.close();
		}
	});
});
