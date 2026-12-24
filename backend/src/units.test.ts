import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { loadConfig, readSecretFiles } from "./config.ts";
import { oidcSettings } from "./auth/oidc.ts";
import { ApiError, errorHandler } from "./http/errors.ts";
import { phoneTrack, splitTrips, toCsv, toGpx, toLogbook } from "./services/analytics.ts";
import { convertConsumption, rateOn, sumCosts, tripCost } from "./services/costs.ts";
import type { Rate, VehicleProfile } from "./services/costs.ts";
import { parseWeeklyPrices } from "./services/fuel.ts";
import { AciError, parseAciCsv, parseAciFiles, parseAciTables } from "./services/aci.ts";
import { restVoltage } from "./services/daily.ts";
import { batteryHealth, deadlineState } from "./services/vehicle.ts";
import { summarize } from "./routes/vehicle.ts";
import { normalizeFix } from "./routes/phones.ts";
import { backupState } from "./services/backups.ts";
import { inSchedule, localTime, scheduleSchema } from "./services/schedule.ts";
import { Throttle } from "./services/throttle.ts";
import { shortAgent } from "./services/notifier.ts";

// Unit tests without database

describe("car: battery, deadlines, trip log, summaries", () => {
	const point = (time: string, status: number, voltage: number | null) =>
		({ time: new Date(time), lat: 45, lon: 9, speed: 0, status, stale: false, voltage });

	test("resting voltage: parked for 2 hours, median", () => {
		const points = [
			point("2026-11-20T01:00:00Z", 2, 12.3),
			point("2026-11-20T08:00:00Z", 0, 14.2),
			point("2026-11-20T09:00:00Z", 2, 12.9),
			point("2026-11-20T11:00:00Z", 2, 12.5),
			point("2026-11-20T12:00:00Z", 2, null),
			point("2026-11-20T13:00:00Z", 2, 12.4)
		];
		// 01:00 counts only with a movement known before the day
		assert.equal(restVoltage(points, null), 12.45);
		assert.equal(restVoltage(points, new Date("2026-11-19T20:00:00Z")), 12.4);
		assert.equal(restVoltage(points.slice(1, 3), null), null);
	});

	test("battery health from the days", () => {
		const days = (values: (number | null)[]) => values.map((restVoltage, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, restVoltage }));
		assert.deepEqual(batteryHealth(days([12.6, null, 12.5])), { state: "unknown", average: null, trendPerMonth: null });
		assert.deepEqual(batteryHealth(days([12.6, 12.6, 12.5])), { state: "good", average: 12.57, trendPerMonth: null });
		assert.equal(batteryHealth(days([12.3, 12.3, 12.3])).state, "fair");
		const falling = batteryHealth(days([12.6, 12.55, 12.5, 12.45, 12.4, 12.35, 12.3, 12.25, 12.2, 12.15]));
		assert.equal(falling.trendPerMonth, -1.5);
		assert.equal(falling.state, "fair");
		assert.equal(batteryHealth(days([12.1, 12.0, 12.1])).state, "low");
	});

	test("deadlines: days and km left, state", () => {
		const item = { due_date: "2026-12-01", due_km: 60000, remind_days: 30, remind_km: 1000 };
		assert.deepEqual(deadlineState(item, 50000, "2026-10-01"), { remainingDays: 61, remainingKm: 10000, expectedDate: null, state: "ok" });
		// Expected at the average km a day: near when within the reminder days, never further than 3 years
		const byKm = { ...item, due_date: null };
		assert.deepEqual(deadlineState(byKm, 50000, "2026-10-01", 100), { remainingDays: null, remainingKm: 10000, expectedDate: "2027-01-09", state: "ok" });
		assert.deepEqual(deadlineState(byKm, 50000, "2026-10-01", 400), { remainingDays: null, remainingKm: 10000, expectedDate: "2026-10-26", state: "soon" });
		assert.equal(deadlineState(byKm, 50000, "2026-10-01", 1).expectedDate, null);
		assert.equal(deadlineState(byKm, 60010, "2026-10-01", 100).expectedDate, null);
		assert.equal(deadlineState(item, 59500, "2026-10-01").state, "soon");
		assert.equal(deadlineState(item, 50000, "2026-11-15").state, "soon");
		assert.equal(deadlineState(item, 50000, "2026-12-01").state, "due");
		assert.equal(deadlineState(item, 60010, "2026-10-01").state, "due");
		assert.deepEqual(deadlineState({ ...item, due_date: null }, null, "2026-10-01"), { remainingDays: null, remainingKm: null, expectedDate: null, state: "ok" });
	});

	test("costs of a trip: price, consumption and wear of the day, sums", () => {
		const rates = (...items: [string, number][]): Rate[] => items.map(([validFrom, value]) => ({ validFrom, value }));
		const profile: VehicleProfile = {
			model: "Panda", fuelUnit: "l_per_100km", fuelType: null, fuelPriceAuto: false, ratesFromRefuels: false,
			rates: { price: rates(["2026-10-01", 1.85], ["2026-11-01", 2]), consumption: rates(["2026-01-01", 6]), wear: rates(["2026-01-01", 0.12]), reimbursement: [] }
		};
		assert.deepEqual(tripCost(100, profile, "2026-10-31"), { fuelL: 6, fuelCost: 11.1, wearCost: 12, cost: 23.1 });
		assert.deepEqual(tripCost(100, profile, "2026-11-01"), { fuelL: 6, fuelCost: 12, wearCost: 12, cost: 24 });
		// Before the first value: the first one
		assert.equal(rateOn(profile.rates.price, "2025-01-01"), 1.85);
		assert.equal(rateOn([], "2026-11-01"), null);
		assert.equal(convertConsumption(20), 5);
		assert.equal(convertConsumption(5), 20);
		// Consumption and wear change too: a heavier car from December
		const later = { ...profile, rates: { ...profile.rates, consumption: rates(["2026-01-01", 6], ["2026-12-01", 7]), wear: rates(["2026-12-01", 0.15]) } };
		assert.deepEqual(tripCost(100, later, "2026-11-30"), { fuelL: 6, fuelCost: 12, wearCost: 15, cost: 27 });
		assert.deepEqual(tripCost(100, later, "2026-12-01"), { fuelL: 7, fuelCost: 14, wearCost: 15, cost: 29 });
		assert.deepEqual(tripCost(10, { ...profile, rates: { ...profile.rates, consumption: rates(["2026-01-01", 6.25]) } }, "2026-10-02"),
			{ fuelL: 0.63, fuelCost: 1.16, wearCost: 1.2, cost: 2.36 });
		assert.deepEqual(tripCost(10, { ...profile, rates: { ...profile.rates, price: [], wear: [] } }, "2026-10-02"), { fuelL: 0.6, fuelCost: null, wearCost: null, cost: null });
		assert.deepEqual(tripCost(10, { ...profile, rates: { ...profile.rates, consumption: [] } }, "2026-10-02"), { fuelL: null, fuelCost: null, wearCost: 1.2, cost: 1.2 });
		assert.deepEqual(sumCosts([tripCost(100, profile, "2026-10-31"), tripCost(100, profile, "2026-11-02")]),
			{ fuelL: 12, fuelCost: 23.1, wearCost: 24, cost: 47.1 });
		assert.deepEqual(sumCosts([]), { fuelL: null, fuelCost: null, wearCost: null, cost: null });
	});

	test("weekly national fuel prices of the Ministry", () => {
		const csv = [
			"DATA_RILEVAZIONE,BENZINA,GASOLIO_AUTO,GPL,METANO",
			'2026-11-09,"1.955,2","2.201,4","833,1","1.890,0"',
			'2026-11-16,"1.969,6","2.210,01","835,66","1.897,98"',
			"2026-11-23,,,,",
			'not a date,"1.000,0",,,',
			'2026-11-30,"12,5","99.999,0","abc",'
		].join("\r\n");
		const weeks = parseWeeklyPrices(csv);
		assert.deepEqual(weeks.map(week => week.week), ["2026-11-30", "2026-11-23", "2026-11-16", "2026-11-09"]);
		assert.deepEqual(weeks[2]!.prices, { petrol: 1.97, diesel: 2.21, lpg: 0.836 });
		// Outside 0.1-10 €/l, empty or invalid: not a price
		assert.deepEqual(weeks[0]!.prices, {});
		assert.deepEqual(weeks[1]!.prices, {});
		assert.throws(() => parseWeeklyPrices("A,B\n1,2"), /Unknown format/);
		assert.throws(() => parseWeeklyPrices(""), /Unknown format/);
	});

	test("trip log CSV in Italian and English, weekly and monthly totals", () => {
		const trip = (start: string, km: number) => ({
			start: new Date(start), end: new Date(Date.parse(start) + 20 * 60e3), startLat: 45.1, startLon: 9.2, endLat: 45.2, endLon: 9.3,
			distanceKm: km, durationMin: 20, maxSpeed: 60, avgSpeed: 30, points: 20, harshBrakes: 0, harshAccels: 0, harshTurns: 0, score: 100, crashes: 0
		});
		const trips = [trip("2026-11-02T07:00:00Z", 12.34), trip("2026-11-03T16:00:00Z", 5), trip("2026-11-04T16:00:00Z", 1)];
		const tags = [{ start: trips[0]!.start, purpose: "business" as const, note: 'Cliente "Rossi"' }, { start: trips[1]!.start, purpose: "personal" as const, note: "" }];
		const italian = toLogbook(trips, tags, "it", "Europe/Rome").split("\r\n");
		assert.equal(italian[1], '2026-11-02;08:00;08:20;45.10000 9.20000;45.20000 9.30000;12,3;20;Lavoro;"Cliente ""Rossi"""');
		assert.equal(italian[3], "2026-11-04;17:00;17:20;45.10000 9.20000;45.20000 9.30000;1,0;20;;");
		assert.deepEqual(italian.slice(5, 9).map(line => line.split(";")[5]), ["12,3", "5,0", "1,0", "18,3"]);
		const english = toLogbook(trips, [], null, "UTC").split("\r\n");
		assert.equal(english[0], 'Date,Start,End,"From (lat, lon)","To (lat, lon)",Km,Duration (min),Purpose,Note');
		assert.equal(english[1], "2026-11-02,07:00,07:20,45.10000 9.20000,45.20000 9.30000,12.3,20,,");
		// Without consumption and wear: no columns of the costs
		const price = [{ validFrom: "2026-10-01", value: 1.8 }, { validFrom: "2026-11-04", value: 2 }];
		const empty: VehicleProfile = { model: "", fuelUnit: "l_per_100km", fuelType: null, fuelPriceAuto: false, ratesFromRefuels: false,
			rates: { price, consumption: [], wear: [], reimbursement: [] } };
		assert.equal(toLogbook(trips, [], null, "UTC", empty).split("\r\n")[0], english[0]);
		// 5 l/100 km at 1.80 €/l, 2 €/l from the 4th; wear 0.10 €/km; totals = sums of the trips
		const costly = toLogbook(trips, tags, "it", "Europe/Rome",
			{ ...empty, rates: { price, consumption: [{ validFrom: "2026-01-01", value: 5 }], wear: [{ validFrom: "2026-01-01", value: 0.1 }], reimbursement: [] } }).split("\r\n");
		assert.match(costly[0]!, /;Note;Litri;Carburante \(€\);Usura \(€\);Costo \(€\)$/);
		assert.match(costly[1]!, /;0,62;1,11;1,23;2,34$/);
		assert.match(costly[3]!, /;0,05;0,10;0,10;0,20$/);
		assert.match(costly[5]!, /^Totale lavoro;;;;;12,3;;;;0,62;1,11;1,23;2,34$/);
		assert.match(costly[7]!, /^Non indicato;;;;;1,0;;;;0,05;0,10;0,10;0,20$/);
		assert.match(costly[8]!, /^Totale;;;;;18,3;;;;0,92;1,66;1,83;3,49$/);
		const english2 = toLogbook(trips, [], "en", "UTC", { ...empty, rates: { price: [], consumption: [{ validFrom: "2026-01-01", value: 6 }], wear: [], reimbursement: [] } }).split("\r\n");
		assert.match(english2[0]!, /,Litres,Fuel \(€\),Wear \(€\),Cost \(€\)$/);
		assert.match(english2[1]!, /,0\.74,,,$/);
		// Electric: kWh; mileage allowance of the business trips only (0.40 €/km, 0.50 from the 4th)
		const allowance = toLogbook(trips, tags, "it", "Europe/Rome", {
			...empty, fuelType: "electric",
			rates: { price: [], consumption: [{ validFrom: "2026-01-01", value: 15 }], wear: [], reimbursement: [{ validFrom: "2026-01-01", value: 0.4 }, { validFrom: "2026-11-04", value: 0.5 }] }
		}).split("\r\n");
		assert.match(allowance[0]!, /;Note;kWh;Carburante \(€\);Usura \(€\);Costo \(€\);Rimborso \(€\)$/);
		assert.match(allowance[1]!, /;1,85;;;;4,94$/);
		assert.match(allowance[3]!, /;0,15;;;;$/);
		assert.match(allowance[5]!, /^Totale lavoro;;;;;12,3;;;;1,85;;;;4,94$/);
		assert.match(allowance[6]!, /^Totale personale;.*;$/);
		assert.match(allowance[8]!, /^Totale;;;;;18,3;;;;2,75;;;;4,94$/);
		const english3 = toLogbook(trips, tags, "en", "UTC", { ...empty, rates: { ...empty.rates, reimbursement: [{ validFrom: "2026-01-01", value: 0.3 }] } }).split("\r\n");
		assert.match(english3[0]!, /,Note,Allowance \(€\)$/);

		const day = (iso: string, km: number, voltage: number | null) => ({
			day: iso, distanceKm: km, businessKm: km / 2, personalKm: 0, drivingMin: 30, trips: 1, maxSpeed: 50 + km,
			restVoltage: voltage, minVoltage: null, trafficBytes: 1000, alarms: 1, carAlarms: 0, harshEvents: 0, drivingScore: null, crashes: 0
		});
		const months = summarize([day("2026-10-31", 10, 12.4), day("2026-11-01", 20, null), day("2026-11-02", 30, 12.6)], value => value.slice(0, 7));
		assert.deepEqual(months[1], {
			period: "2026-11", distanceKm: 50, businessKm: 25, personalKm: 0, drivingMin: 60, trips: 2, maxSpeed: 80,
			trafficBytes: 2000, alarms: 2, restVoltage: 12.6, harshEvents: 0, drivingScore: null, crashes: 0, days: 2
		});
		assert.equal(months[0]!.restVoltage, 12.4);
	});
});

describe("state of the backups", () => {
	test("last dump and integrity check of homelab-edge, stale", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-backups-"));
		try {
			assert.deepEqual(await backupState(dir), { configured: true, lastBackup: null, stale: true, check: null, checkStale: false });
			fs.writeFileSync(path.join(dir, "last-backup.json"), "not json");
			fs.writeFileSync(path.join(dir, "last-check.json"), JSON.stringify({ time: "2026-11-16T04:00:00+01:00", ok: "yes" }));
			assert.deepEqual([(await backupState(dir)).lastBackup, (await backupState(dir)).check], [null, null]);
			const backup = { time: "2026-11-21T03:30:12+01:00", ok: true, error: null, file: "daily/car_tracking-20261121-033000.dump", bytes: 150 };
			const check = { time: "2026-11-16T04:00:00+01:00", ok: true, error: null };
			fs.writeFileSync(path.join(dir, "last-backup.json"), `${JSON.stringify(backup)}
`);
			fs.writeFileSync(path.join(dir, "last-check.json"), JSON.stringify(check));
			assert.deepEqual(await backupState(dir, Date.parse("2026-11-21T12:00:00Z")), {
				configured: true,
				lastBackup: { ...backup, time: new Date("2026-11-21T02:30:12Z") },
				stale: false,
				check: { ...check, time: new Date("2026-11-16T03:00:00Z") },
				checkStale: false
			});
			const later = await backupState(dir, Date.parse("2026-11-26T12:00:00Z"));
			assert.deepEqual([later.stale, later.checkStale], [true, true]);
			fs.writeFileSync(path.join(dir, "last-backup.json"), JSON.stringify({ ...backup, ok: false, error: "pg_dump: connection refused", file: null, bytes: null }));
			fs.writeFileSync(path.join(dir, "last-check.json"), JSON.stringify({ ...check, ok: false, error: "pg_amcheck: corruption" }));
			const failed = await backupState(dir, Date.parse("2026-11-21T12:00:00Z"));
			assert.deepEqual([failed.stale, failed.checkStale, failed.lastBackup?.error], [true, true, "pg_dump: connection refused"]);
			assert.deepEqual(await backupState(""), { configured: false, lastBackup: null, stale: true, check: null, checkStale: false });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("schedules of the arrival areas", () => {
	const rome = "Europe/Rome";
	// Monday 23 November 2026, winter time (UTC+1)
	const at = (day: number, clock: string) => new Date(`2026-11-${22 + day}T${clock}:00+01:00`);

	test("local day and time in the time zone", () => {
		assert.deepEqual(localTime(at(1, "08:30"), rome), { day: 1, minutes: 510 });
		assert.deepEqual(localTime(at(7, "23:59"), rome), { day: 7, minutes: 1439 });
		assert.deepEqual(localTime(new Date("2026-11-23T00:30:00Z"), "UTC"), { day: 1, minutes: 30 });
	});

	test("windows in a day, across midnight, whole days", () => {
		const school = scheduleSchema.parse({ days: [5, 1, 2, 3, 4, 1], from: "07:30", to: "08:30" });
		assert.deepEqual(school.days, [1, 2, 3, 4, 5]);
		assert.equal(inSchedule(school, at(1, "07:30"), rome), true);
		assert.equal(inSchedule(school, at(1, "08:30"), rome), false);
		assert.equal(inSchedule(school, at(6, "08:00"), rome), false);

		// Friday night to Saturday morning, Sunday night to Monday morning
		const night = scheduleSchema.parse({ days: [5, 7], from: "23:00", to: "06:00" });
		assert.equal(inSchedule(night, at(5, "23:30"), rome), true);
		assert.equal(inSchedule(night, at(6, "05:59"), rome), true);
		assert.equal(inSchedule(night, at(6, "23:30"), rome), false);
		assert.equal(inSchedule(night, at(1, "03:00"), rome), true);
		assert.equal(inSchedule(night, at(1, "12:00"), rome), false);
		assert.equal(inSchedule(night, at(5, "03:00"), rome), false);

		const weekend = scheduleSchema.parse({ days: [6, 7], from: "00:00", to: "00:00" });
		assert.equal(inSchedule(weekend, at(7, "15:00"), rome), true);
		assert.equal(inSchedule(weekend, at(1, "00:00"), rome), false);
		assert.equal(inSchedule(null, at(1, "00:00"), rome), true);

		for (const wrong of [{ days: [], from: "07:00", to: "08:00" }, { days: [0], from: "07:00", to: "08:00" }, { days: [1], from: "24:00", to: "08:00" },
			{ days: [1], from: "7:00", to: "08:00" }, { days: [1], from: "07:00" }]) {
			assert.equal(scheduleSchema.safeParse(wrong).success, false, JSON.stringify(wrong));
		}
	});
});

describe("trips of the phones and export", () => {
	test("short stops stay in the trip, a long stop closes it", () => {
		const t0 = Date.parse("2026-01-01T08:00:00Z");
		const at = (minute: number, moving: boolean, step: number) =>
			({ time: new Date(t0 + minute * 60e3), lat: 45 + step * 0.005, lon: 9, speed: moving ? 30 : 0, status: moving ? 0 : 1, stale: false });
		const points = [];
		let step = 0;
		for (let minute = 0; minute <= 60; minute++) {
			const moving = minute <= 10 || (minute >= 13 && minute <= 20) || minute >= 51;
			if (moving) step++;
			points.push(at(minute, moving, step));
		}
		const track = phoneTrack(points);
		assert.deepEqual([track[11]!.status, track[21]!.status, track[22]!.status], [0, 1, 2]);
		assert.equal(points[22]!.status, 1, "the input is not changed");
		const trips = splitTrips(track);
		assert.deepEqual(trips.map(trip => [trip.start.getTime() - t0, trip.end.getTime() - t0].map(ms => ms / 60e3)), [[0, 21], [51, 60]]);
	});

	test("GPX escapes the name, CSV leaves empty fields", () => {
		assert.match(toGpx("A&B <x>", [], []), /<name>A&amp;B &lt;x&gt;<\/name>/);
		const point = { time: new Date(0), lat: null, lon: null, speed: null, status: 2, stale: true, altitude: null, accuracy: null, satellites: null, signal: null, voltage: null };
		assert.equal(toCsv([point], []).split("\r\n")[1], "1970-01-01T00:00:00.000Z,,,,,,,,,2,1,");
	});
});

describe("fixes of the phones", () => {
	test("values out of range: clamped, unknown or the fix dropped", () => {
		const base = { time: new Date(0), lat: 45, lon: 9, accuracy: 12.4, speed: 30.6, altitude: 240.4 };
		assert.deepEqual(normalizeFix(base), { ...base, accuracy: 12, speed: 31, altitude: 240 });
		assert.deepEqual(normalizeFix({ ...base, accuracy: 2e6, speed: -1, altitude: -1500 }), { ...base, accuracy: 100000, speed: null, altitude: null });
		assert.deepEqual(normalizeFix({ ...base, speed: 950, altitude: 11000 }), { ...base, accuracy: 12, speed: 400, altitude: null });
		assert.deepEqual(normalizeFix({ ...base, speed: null, altitude: null }), { ...base, accuracy: 12, speed: null, altitude: null });
		for (const wrong of [{ lat: -90.5 }, { lon: 181 }, { accuracy: -0.1 }]) assert.equal(normalizeFix({ ...base, ...wrong }), null);
	});
});

describe("new login", () => {
	test("short description of the browser", () => {
		const cases: [string | undefined, string][] = [
			["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox, Windows"],
			["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0", "Edge, Windows"],
			["Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36", "Chrome, Android"],
			["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", "Safari, iOS"],
			["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", "Safari, macOS"],
			["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox, Linux"],
			["Dart/3.10 (dart:io)", ""],
			[undefined, ""]
		];
		for (const [agent, expected] of cases) assert.equal(shortAgent(agent), expected, agent);
	});
});

describe("throttle", () => {
	test("bans after the limit, forgets old entries", () => {
		const throttle = new Throttle(2, 1000, 5000);
		assert.equal(throttle.hit("a", 0), true);
		assert.equal(throttle.hit("a", 10), true);
		assert.equal(throttle.hit("a", 20), false);
		assert.equal(throttle.isBanned("a", 30), true);
		assert.equal(throttle.hit("a", 2000), false);
		assert.equal(throttle.isBanned("a", 6000), false);
		// New window after the ban
		assert.equal(throttle.hit("a", 6000), true);
		assert.equal(throttle.hit("b", 0), true);
		assert.equal(throttle.size, 2);
		throttle.sweep(3000);
		assert.equal(throttle.size, 1);
		throttle.sweep(10000);
		assert.equal(throttle.size, 0);
	});
});

describe("configuration", () => {
	const base = { DATABASE_URL: "postgres://localhost/x", CRYPTO_MASTER_KEY: "k".repeat(32), PUBLIC_URL: "https://cars.example.com/", OIDC_ISSUER: "https://auth.example.com/" };

	test("defaults and normalization", () => {
		const config = loadConfig(base);
		assert.equal(config.PUBLIC_URL, "https://cars.example.com");
		assert.equal(config.TIMEZONE, "Europe/Rome");
		assert.equal(config.RATE_LIMIT, 300);
		// OpenCelliD: Italy always, empty = only the countries where the trackers have been
		assert.deepEqual([config.OPENCELLID_MCC, loadConfig({ ...base, OPENCELLID_MCC: "" }).OPENCELLID_MCC], [["222"], []]);
		// Limits of the connections to the database: 0 turns one off, negative values are refused
		assert.deepEqual([config.DATABASE_STATEMENT_TIMEOUT_MS, config.DATABASE_LOCK_TIMEOUT_MS, config.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS], [30000, 10000, 60000]);
		assert.equal(loadConfig({ ...base, DATABASE_STATEMENT_TIMEOUT_MS: "0" }).DATABASE_STATEMENT_TIMEOUT_MS, 0);
		assert.throws(() => loadConfig({ ...base, DATABASE_LOCK_TIMEOUT_MS: "-1" }), /DATABASE_LOCK_TIMEOUT_MS/);
		assert.throws(() => loadConfig({ ...base, DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: "1.5" }), /DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS/);
			});

	test("login provider: defaults, production checks, client secret", () => {
		const config = loadConfig(base);
		assert.equal(config.OIDC_ISSUER, "https://auth.example.com");
		assert.equal(config.OIDC_CLIENT_ID, "car-tracking");
		assert.equal(config.OIDC_ACCESS_GROUP, "car-tracking");
		assert.equal(config.OIDC_ADMIN_GROUP, "car-tracking-admin");
		assert.equal(config.OIDC_REAUTH_DAYS, 30);
		assert.throws(() => loadConfig({ ...base, NODE_ENV: "production", OIDC_ISSUER: "http://auth.example.com", PUBLIC_URL: "http://cars", OIDC_CA_FILE: "ca.pem" }),
			(error: Error) => /OIDC_ISSUER: must be https/.test(error.message) && /PUBLIC_URL: must be https/.test(error.message) && /OIDC_CA_FILE: development only/.test(error.message));
		assert.equal(loadConfig({ ...base, NODE_ENV: "production" }).NODE_ENV, "production");

		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-oidc-"));
		try {
			fs.writeFileSync(path.join(dir, "secret"), `${"s".repeat(64)}\n`);
			fs.writeFileSync(path.join(dir, "ca.pem"), "PEM");
			const settings = oidcSettings(loadConfig({ ...base, OIDC_CLIENT_SECRET_FILE: path.join(dir, "secret"), OIDC_CA_FILE: path.join(dir, "ca.pem") }));
			assert.equal(settings.clientSecret, "s".repeat(64));
			assert.equal(settings.redirectUri, "https://cars.example.com/api/auth/oidc/callback");
			assert.equal(settings.ca?.toString(), "PEM");
			assert.equal(oidcSettings(loadConfig({ ...base, OIDC_CLIENT_SECRET: " value " })).clientSecret, "value");
			assert.throws(() => oidcSettings(loadConfig({ ...base, OIDC_CLIENT_SECRET_FILE: path.join(dir, "missing") })), /OIDC_CLIENT_SECRET_FILE: can't read .* \(ENOENT\)/);
			assert.throws(() => oidcSettings(loadConfig(base)), /client secret missing/);
			assert.throws(() => oidcSettings(loadConfig({ ...base, NODE_ENV: "production", OIDC_CLIENT_SECRET: "short" })), /too short/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("secrets from files: password into the address, optional files may be missing", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-secrets-"));
		const file = (name: string, value: string) => {
			fs.writeFileSync(path.join(dir, name), value);
			return path.join(dir, name);
		};
		try {
			const files = {
				DATABASE_URL: "postgres://car_tracking@homelab-db:5432/car_tracking", PUBLIC_URL: base.PUBLIC_URL, OIDC_ISSUER: base.OIDC_ISSUER,
				CRYPTO_MASTER_KEY_FILE: file("key", `${"m".repeat(64)}\n`), DATABASE_PASSWORD_FILE: file("db", "0a1b2c\n"),
				GITHUB_TOKEN_FILE: file("github", ""), OPENCELLID_TOKEN_FILE: path.join(dir, "missing")
			};
			const config = loadConfig(files);
			assert.equal(config.CRYPTO_MASTER_KEY, "m".repeat(64));
			assert.equal(config.DATABASE_URL, "postgres://car_tracking:0a1b2c@homelab-db:5432/car_tracking");
			assert.deepEqual([config.GITHUB_TOKEN, config.OPENCELLID_TOKEN], ["", ""]);
			assert.equal(readSecretFiles({ DATABASE_PASSWORD: "x", DATABASE_URL: "not a url" }).DATABASE_URL, "not a url");
			assert.throws(() => loadConfig({ ...files, CRYPTO_MASTER_KEY_FILE: path.join(dir, "missing") }), /CRYPTO_MASTER_KEY_FILE: can't read .* \(ENOENT\)/);
			// A folder created by Docker for a file that didn't exist
			assert.throws(() => loadConfig({ ...files, GITHUB_TOKEN_FILE: dir }), /GITHUB_TOKEN_FILE: can't read/);
			assert.throws(() => loadConfig({ ...files, CRYPTO_MASTER_KEY: "k".repeat(32) }), /set CRYPTO_MASTER_KEY or CRYPTO_MASTER_KEY_FILE, not both/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("invalid values are reported together", () => {
		assert.throws(() => loadConfig({ ...base, TIMEZONE: "Mars/Olympus", CRYPTO_MASTER_KEY: "short" }), (error: Error) =>
			/TIMEZONE: unknown time zone/.test(error.message) && /CRYPTO_MASTER_KEY/.test(error.message));
	});
});

describe("error handler", () => {
	const reply = () => {
		const sent: { status?: number; body?: unknown; headers?: Record<string, string> } = {};
		const object = {
			status (code: number) { sent.status = code; return object; },
			header (name: string, value: string) { sent.headers = { ...sent.headers, [name]: value }; return object; },
			send (body: unknown) { sent.body = body; return object; }
		};
		return { sent, reply: object as unknown as FastifyReply };
	};
	const logged: unknown[][] = [];
	const request = { method: "GET", routeOptions: {}, log: { error: (...args: unknown[]) => logged.push(args) } } as unknown as FastifyRequest;

	test("API errors, framework errors, internal errors without details", () => {
		const api = reply();
		errorHandler(new ApiError(409, "email_taken", "Taken"), request, api.reply);
		assert.deepEqual(api.sent, { status: 409, body: { error: "email_taken", message: "Taken" } });

		const framework = reply();
		errorHandler(Object.assign(new Error("Body too large"), { statusCode: 413, code: "FST_ERR_CTP_BODY_TOO_LARGE" }), request, framework.reply);
		assert.deepEqual(framework.sent, { status: 413, body: { error: "fst_err_ctp_body_too_large", message: "Body too large" } });

		const anonymous = reply();
		errorHandler(Object.assign(new Error("Nope"), { statusCode: 418 }) as FastifyError, request, anonymous.reply);
		assert.deepEqual(anonymous.sent.body, { error: "error", message: "Nope" });

		const internal = reply();
		errorHandler(new Error("password=secret in the query") as FastifyError, request, internal.reply);
		assert.deepEqual(internal.sent, { status: 500, body: { error: "internal", message: "Internal error" } });
		// In the log (and the platform log) by route, without a route: unknown
		assert.equal(logged.length, 1);
		assert.equal(logged[0]![1], "GET (unknown)");
	});

	test("database unreachable, shutting down or starting: 503 with a retry", () => {
		for (const code of ["ECONNREFUSED", "ENOTFOUND", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "57P03", "08006"]) {
			const unavailable = reply();
			errorHandler(Object.assign(new Error(`connect ${code}`), { code }) as FastifyError, request, unavailable.reply);
			assert.deepEqual(unavailable.sent, {
				status: 503, headers: { "retry-after": "10" }, body: { error: "unavailable", message: "Service temporarily unavailable" }
			}, code);
		}
		assert.equal(logged.at(-1)![1], "GET (unknown)");
		// A lock not obtained within lock_timeout: busy for a moment, the same answer
		const busy = reply();
		errorHandler(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }) as FastifyError, request, busy.reply);
		assert.deepEqual(busy.sent, {
			status: 503, headers: { "retry-after": "10" }, body: { error: "unavailable", message: "Service temporarily unavailable" }
		});
		// Other errors of the database stay internal errors
		const other = reply();
		errorHandler(Object.assign(new Error("duplicate key"), { code: "23505" }) as FastifyError, request, other.reply);
		assert.equal(other.sent.status, 500);
		// A client error with a network-like code keeps its status
		const client = reply();
		errorHandler(Object.assign(new Error("Too many"), { statusCode: 429, code: "ECONNRESET" }) as FastifyError, request, client.reply);
		assert.equal(client.sent.status, 429);
	});

	test("statement or idle transaction over the limits of the session: 504, in the log", () => {
		const errors = logged.length;
		for (const code of ["57014", "25P03"]) {
			const timeout = reply();
			errorHandler(Object.assign(new Error("canceling statement due to statement timeout"), { code }) as FastifyError, request, timeout.reply);
			assert.deepEqual(timeout.sent, { status: 504, body: { error: "timeout", message: "The request took too long" } }, code);
		}
		assert.equal(logged.length, errors + 2);
		const [fields, message] = logged.at(-1)! as [{ component: string; status: number; err: { code: string } }, string];
		assert.deepEqual([fields.component, fields.status, fields.err.code, message], ["http", 504, "25P03", "GET (unknown)"]);
		// A client error keeps its status
		const client = reply();
		errorHandler(Object.assign(new Error("Nope"), { statusCode: 400, code: "57014" }) as FastifyError, request, client.reply);
		assert.equal(client.sent.status, 400);
	});
});

describe("web compression script", () => {
	test("command line", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-compress-"));
		try {
			fs.writeFileSync(path.join(root, "app.js"), "x".repeat(4096));
			fs.writeFileSync(path.join(root, "image.png"), Buffer.alloc(4096));
			const output = execFileSync(process.execPath, ["scripts/compress-web.ts", root], { encoding: "utf8" });
			assert.match(output, /Compressed 1 files/);
			assert.ok(fs.existsSync(path.join(root, "app.js.br")));
			assert.equal(fs.existsSync(path.join(root, "image.png.br")), false);
			assert.throws(() => execFileSync(process.execPath, ["scripts/compress-web.ts"], { stdio: "pipe" }));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("ACI tables", () => {
	test("CSV of a year: header, fuels, decimal comma, errors by line", () => {
		const rows = parseAciCsv("\uFEFFMarca;Modello;Carburante;Usura;Costo\r\nFIAT;Panda 1.2 69cv;Benzina;0,182;0,451\n\n" +
			"\"ALFA ROMEO\" ; \"Junior \"\"Elettrica\"\"; 54 kWh\";electric;;0.6\nDACIA;Sandero;;0.15;\n");
		assert.deepEqual(rows, [
			{ make: "FIAT", model: "Panda 1.2 69cv", fuelType: "petrol", wear: 0.182, cost: 0.451 },
			{ make: "ALFA ROMEO", model: "Junior \"Elettrica\"; 54 kWh", fuelType: "electric", wear: null, cost: 0.6 },
			{ make: "DACIA", model: "Sandero", fuelType: null, wear: 0.15, cost: null }
		]);
		assert.throws(() => parseAciCsv("FIAT;Panda;benzina;0,1;0,4"), (error: Error) => error instanceof AciError && /^Line 1: header/.test(error.message));
		assert.throws(() => parseAciCsv("make;model\n"), /No models/);
		const bad = ["FIAT;Panda;benzina;0,1;0,4;x", ";Panda;benzina;0,1;", `FIAT;${"x".repeat(121)};;0,1;`, "FIAT;Panda;kerosene;0,1;",
			"FIAT;Panda;constructor;0,1;", "FIAT;Panda;;11;", "FIAT;Panda;;caro;", "FIAT;Panda;gpl;;"];
		assert.throws(() => parseAciCsv(["make", ...bad].join("\n")), (error: Error) => error.message === [
			"Line 2: too many columns", "Line 3: make and model needed", "Line 4: make or model too long", "Line 5: unknown fuel \"kerosene\"",
			"Line 6: unknown fuel \"constructor\"", "Line 7: wear and cost: €/km between 0 and 10", "Line 8: wear and cost: €/km between 0 and 10",
			"Line 9: wear or cost needed"
		].join("\n"));
		assert.throws(() => parseAciCsv(["make", ...Array(25).fill(";")].join("\n")), (error: Error) => error.message.endsWith("... 5 more"));
	});

	test("tables of the Gazzetta Ufficiale as text: fuel from the title, make and model, cost per km", () => {
		const page = (title: string, ...rows: string[]) => [
			"23-12-2025                               Supplemento ordinario n. 40 alla GAZZETTA UFFICIALE                                     Serie generale - n. 297",
			"                                                            FRINGE BENEFIT 2026",
			`                                                    AUTOVEICOLI ${title}`,
			"                                                                                        COSTO KM BENEFIT BENEFIT BENEFIT          BENEFIT",
			"               ID Modello        Marca                        Modello",
			"                                                                                        15.000 KM ANNUALE ANNUALE ANNUALE        ANNUALE",
			...rows
		].join("\n");
		const petrol = page("A BENZINA IN PRODUZIONE",
			"                 23383      ALFA ROMEO       GIULIA 2.0 TURBO Q4 VELOCE 280CV AWD         0,9011   3.379,13 4.054,95 6.758,25     8.109,90",
			"                     MG                 MG3 1.5 116CV MOD 2025                      0,4217   1.581,38    1.897,65    3.162,75    3.795,30",
			"                 30336      DR AUTOMOBILES DR 7 1.5 T 160CV                           0,6177   2.316,38   2.779,65   4.632,75   5.559,30",
			"                 30559      MERCEDES           GT 63 4.0 4MATIC 585CV                      2,1484   8.056,50    9.667,80   16.113,00   19.335,60");
		const gas = page("A BENZINA-GPL, BENZINA-METANO e METANO ESCLUSIVO FUORI PRODUZIONE",
			"          29878      DR AUTOMOBILES     DR 4 2022 1.5 116CV BENZ+GPL                0,4450   1.668,75   2.002,50   3.337,50   4.005,00",
			"          22182      DR AUTOMOBILES DR0 1.0 70CV BIFUEL                         0,2864   1.074,00   1.288,80   2.148,00   2.577,60",
			"          21000      FIAT             PANDA 0.9 TWINAIR METANO                  0,3100   1.162,50   1.395,00   2.325,00   2.790,00",
			"          21609      GREAT WALL MOTORS H6 2.0 143CV 4X2                         0,5292   1.984,50 2.381,40 3.969,00 4.762,80");
		const electric = page("ELETTRICI IN PRODUZIONE", "             30333   ABARTH          500E ELETTRICA                             0,4426    663,90  1.659,75 1.991,70");
		const others = ["A GASOLIO FUORI PRODUZIONE", "IBRIDO-BENZINA IN PRODUZIONE", "IBRIDI PLUG-IN FUORI PRODUZIONE"]
			.map(title => page(title, "         24888      ALFA ROMEO   GIULIA 2.2 TD 136CV                                 0,5527   2.072,63 2.487,15 4.145,25 4.974,30"));
		const row = (make: string, model: string, fuelType: string | null, cost: number) => ({ make, model, fuelType, wear: null, cost });
		// Makes with one space before the model: the ones met elsewhere, otherwise the first word
		assert.deepEqual(parseAciFiles([petrol, gas, electric, ...others]), [
			row("ALFA ROMEO", "GIULIA 2.0 TURBO Q4 VELOCE 280CV AWD", "petrol", 0.9011),
			row("MG", "MG3 1.5 116CV MOD 2025", "petrol", 0.4217),
			row("DR AUTOMOBILES", "DR 7 1.5 T 160CV", "petrol", 0.6177),
			row("MERCEDES", "GT 63 4.0 4MATIC 585CV", "petrol", 2.1484),
			row("DR AUTOMOBILES", "DR 4 2022 1.5 116CV BENZ+GPL", "lpg", 0.445),
			row("DR AUTOMOBILES", "DR0 1.0 70CV BIFUEL", "lpg", 0.2864),
			row("FIAT", "PANDA 0.9 TWINAIR METANO", null, 0.31),
			row("GREAT", "WALL MOTORS H6 2.0 143CV 4X2", null, 0.5292),
			row("ABARTH", "500E ELETTRICA", "electric", 0.4426),
			row("ALFA ROMEO", "GIULIA 2.2 TD 136CV", "diesel", 0.5527),
			row("ALFA ROMEO", "GIULIA 2.2 TD 136CV", "hybrid", 0.5527),
			row("ALFA ROMEO", "GIULIA 2.2 TD 136CV", "hybrid", 0.5527)
		]);
		assert.deepEqual(parseAciFiles(["marca;modello;carburante;usura;costo\nFIAT;Panda;;;0,4"]), [row("FIAT", "Panda", null, 0.4)]);
		assert.throws(() => parseAciFiles(["make;model\nFIAT;Panda;;;0,4", petrol]), /A CSV goes alone/);
		assert.throws(() => parseAciTables("nothing here"), /No models/);
		assert.throws(() => parseAciTables(page("A IDROGENO IN PRODUZIONE")), /Unknown table "A IDROGENO IN PRODUZIONE"/);
		assert.throws(() => parseAciTables(petrol.split("\n").slice(6).join("\n")), /Row before the title/);
	});
});
