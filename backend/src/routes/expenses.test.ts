import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { spending, toExpensesCsv } from "../services/expenses.ts";
import type { Expense } from "../services/expenses.ts";
import type { Refuel } from "../services/refuels.ts";
import { sendMonthlySummaries, previousMonth } from "../services/summary.ts";
import { Harness } from "../test/harness.ts";
import type { User } from "../test/harness.ts";
import { MAX_EXPENSES } from "./expenses.ts";

// Expenses: totals of a year with the refuels, the amount of a deadline done, the file for a
// spreadsheet, the dashboards, the summary of the month, nothing left for the next owner

const expense = (id: number, day: string, category: Expense["category"], amount: number, note = ""): Expense =>
	({ id, day, category, amount, odometerKm: null, note });
const refuel = (id: number, day: string, cost: number | null): Refuel => ({ id, day, litres: 10, cost, odometerKm: null, full: true, place: null, note: "" });

test("really spent: fuel and expenses by category and month, per km", () => {
	const items = [expense(1, "2026-02-10", "tolls", 10.1), expense(2, "2026-02-01", "tolls", 0.2), expense(3, "2026-01-05", "insurance", 400)];
	const fuel = [refuel(1, "2026-02-03", 50), refuel(2, "2026-03-03", null)];
	assert.deepEqual(spending(items, fuel, 1000), {
		total: 460.3,
		fuel: 50,
		categories: [{ category: "tolls", amount: 10.3 }, { category: "insurance", amount: 400 }],
		distanceKm: 1000,
		perKm: 0.46,
		months: [
			{ month: "2026-03", total: null, refuels: { count: 1, cost: null } },
			{ month: "2026-02", total: 60.3, refuels: { count: 1, cost: 50 } },
			{ month: "2026-01", total: 400, refuels: { count: 0, cost: null } }
		]
	});
	// A few km say nothing about the cost of one
	assert.equal(spending(items, fuel, 99).perKm, null);
	assert.deepEqual(spending([], [], 5000), { total: null, fuel: null, categories: [], distanceKm: 5000, perKm: null, months: [] });
});

test("file for a spreadsheet in both languages, notes never run as formulas", () => {
	const items = [expense(1, "2026-02-10", "fines", 42.5, "=1+1; \"ztl\""), expense(2, "2026-01-05", "tyres", 1200)];
	assert.equal(toExpensesCsv(items, [refuel(1, "2026-01-20", 60), refuel(2, "2026-01-21", null)], "it", false), "\ufeff" + [
		"Data;Categoria;Importo (€);Contachilometri (km);Note",
		"2026-01-05;Gomme;1200,00;;\"\"",
		"2026-01-20;Rifornimento;60,00;;\"\"",
		"2026-01-21;Rifornimento;;;\"\"",
		"2026-02-10;Multe;42,50;;\"'=1+1; \"\"ztl\"\"\"",
		"Totale;;1302,50;;"
	].join("\r\n") + "\r\n");
	const english = toExpensesCsv([], [refuel(1, "2026-01-20", 6)], "en", true);
	assert.match(english, /2026-01-20,Charge,6\.00,,""\r\nTotal,,6\.00,,\r\n$/);
	assert.match(toExpensesCsv([], [], null, false), /Total,,0\.00,,/);
});

describe("expenses", { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL not set" }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let vehicle: number;
	let today: string;
	let year: number;

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		vehicle = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Punto" } })).body.id;
		today = (await h.sql<{ day: string }[]>`SELECT to_char(now() AT TIME ZONE ${h.server.ctx.config.TIMEZONE}, 'YYYY-MM-DD') AS day`)[0]!.day;
		year = Number(today.slice(0, 4));
	});
	after(async () => {
		await h?.close();
	});

	test("added, changed, moved to another year, removed", async () => {
		const path = `/api/devices/${vehicle}/expenses`;
		const empty = (await h.api("GET", path, { token: anna.token })).body;
		assert.deepEqual([empty.year, empty.firstYear, empty.lastYear, empty.expenses, empty.total], [year, year, year, [], null]);

		const added = (await h.api("POST", path, { token: anna.token, body: { category: "parking", amount: 3.5 } })).body;
		assert.deepEqual(added.expenses.map(({ id: _id, ...rest }: Expense) => rest),
			[{ category: "parking", day: today, amount: 3.5, odometerKm: null, note: "" }]);
		const id = added.expenses[0].id;

		// The answer shows the year where the expense went
		const moved = (await h.api("PATCH", `/api/expenses/${id}`, { token: anna.token,
			body: { day: `${year - 1}-03-04`, amount: 4, category: "tolls", odometerKm: 1200, note: "A4" } })).body;
		assert.deepEqual([moved.year, moved.firstYear, moved.expenses[0]],
			[year - 1, year - 1, { id, category: "tolls", day: `${year - 1}-03-04`, amount: 4, odometerKm: 1200, note: "A4" }]);
		const noted = (await h.api("PATCH", `/api/expenses/${id}`, { token: anna.token, body: { note: "" } })).body;
		assert.deepEqual([noted.year, noted.expenses[0].odometerKm, noted.expenses[0].note], [year - 1, 1200, ""]);
		assert.deepEqual((await h.api("GET", path, { token: anna.token })).body.expenses, []);

		// With the refuels and the km of the year
		await h.api("POST", `/api/devices/${vehicle}/refuels`, { token: anna.token, body: { day: `${year - 1}-03-10`, litres: 30, cost: 56 } });
		await h.sql`INSERT INTO daily_stats ${h.sql({ device_id: vehicle, day: `${year - 1}-03-10`, distance_km: 200, business_km: 0, personal_km: 0,
			driving_min: 60, trips: 1, max_speed: 90, rest_voltage: null, min_voltage: null, traffic_bytes: 0, alarms: 0 })}`;
		const full = (await h.api("GET", `${path}?year=${year - 1}`, { token: anna.token })).body;
		assert.deepEqual([full.total, full.fuel, full.distanceKm, full.perKm, full.energyUnit], [60, 56, 200, 0.3, "l"]);
		assert.deepEqual(full.months, [{ month: `${year - 1}-03`, total: 60, refuels: { count: 1, cost: 56 } }]);

		const file = await h.api("GET", `${path}/export?year=${year - 1}`, { token: anna.token });
		assert.equal(file.status, 200);
		assert.match(String(file.headers.get("content-disposition")), new RegExp(`Punto-${year - 1}\\.csv`));

		const removed = (await h.api("DELETE", `/api/expenses/${id}`, { token: anna.token })).body;
		assert.deepEqual([removed.year, removed.expenses, removed.total], [year - 1, [], 56]);
		assert.equal((await h.api("DELETE", `/api/expenses/${id}`, { token: anna.token })).status, 404);
	});

	test("values, future days, other users, phones, limit", async () => {
		const path = `/api/devices/${vehicle}/expenses`;
		const valid = { category: "washing", amount: 10 };
		for (const wrong of [{ ...valid, amount: 0 }, { ...valid, amount: 100_001 }, { ...valid, category: "fuel" }, { ...valid, day: "2026-02-31x" },
			{ ...valid, note: "x".repeat(201) }, { ...valid, more: 1 }, { amount: 5 }]) {
			assert.equal((await h.api("POST", path, { token: anna.token, body: wrong })).status, 400, JSON.stringify(wrong));
		}
		const tomorrow = new Date(Date.parse(today) + 2 * 86400e3).toISOString().slice(0, 10);
		assert.equal((await h.api("POST", path, { token: anna.token, body: { ...valid, day: tomorrow } })).body.error, "expense_future");
		assert.equal((await h.api("GET", `${path}?year=1999`, { token: anna.token })).status, 400);

		const id = (await h.api("POST", path, { token: anna.token, body: valid })).body.expenses[0].id;
		assert.equal((await h.api("PATCH", `/api/expenses/${id}`, { token: anna.token, body: { day: tomorrow } })).body.error, "expense_future");
		for (const [method, url] of [["GET", path], ["GET", `${path}/export`], ["POST", path], ["PATCH", `/api/expenses/${id}`], ["DELETE", `/api/expenses/${id}`]] as const) {
			assert.equal((await h.api(method, url, { token: bruno.token, ...method === "POST" ? { body: valid } : method === "PATCH" ? { body: { amount: 1 } } : {} })).status,
				404, `${method} ${url}`);
			assert.equal((await h.api(method, url)).status, 401);
		}
		await h.sql`INSERT INTO expenses (device_id, category, day, amount) SELECT ${vehicle}, 'other', '2001-01-01', 1 FROM generate_series(1, ${MAX_EXPENSES})`;
		assert.equal((await h.api("POST", path, { token: anna.token, body: valid })).body.error, "too_many_expenses");
		await h.sql`DELETE FROM expenses WHERE device_id = ${vehicle}`;
	});

	test("the amount of a deadline done becomes an expense", async () => {
		const deadline = async (body: object) => (await h.api("POST", `/api/devices/${vehicle}/maintenance`, { token: anna.token, body })).body.id;
		const recurring = await deadline({ kind: "insurance", dueDate: today, everyMonths: 12 });
		const done = await h.api("POST", `/api/maintenance/${recurring}/done`, { token: anna.token, body: { km: 5000, cost: 380.5 } });
		assert.equal(done.body.next.dueDate.slice(0, 4), String(year + 1));
		const custom = await deadline({ kind: "other", title: "Tende", dueDate: today });
		assert.deepEqual((await h.api("POST", `/api/maintenance/${custom}/done`, { token: anna.token, body: { km: null, cost: 20 } })).body, { next: null });
		const free = await deadline({ kind: "tax", dueDate: today });
		await h.api("POST", `/api/maintenance/${free}/done`, { token: anna.token, body: {} });
		const wrong = await deadline({ kind: "tax", dueDate: today });
		assert.equal((await h.api("POST", `/api/maintenance/${wrong}/done`, { token: anna.token, body: { doneOn: "2999-01-01", cost: 5 } })).body.error, "expense_future");

		const state = (await h.api("GET", `/api/devices/${vehicle}/expenses`, { token: anna.token })).body;
		assert.deepEqual(state.expenses.map((item: Expense) => [item.category, item.amount, item.odometerKm, item.note]),
			[["other", 20, null, "Tende"], ["insurance", 380.5, 5000, ""]]);
		const { log } = (await h.api("GET", `/api/devices/${vehicle}/maintenance`, { token: anna.token })).body;
		assert.deepEqual(log.map((item: { kind: string; cost: number | null }) => [item.kind, item.cost]), [["tax", null], ["other", 20], ["insurance", 380.5]]);
	});

	test("dashboards, summary of the month, export of the account, released vehicle", async () => {
		await h.api("POST", `/api/devices/${vehicle}/refuels`, { token: anna.token, body: { litres: 20, cost: 40 } });
		const value = async (metric: string, view = "number") => (await h.api("POST", "/api/dashboards/data",
			{ token: anna.token, body: { period: "7d", widgets: [{ id: "w", metric, view, devices: "all" }] } })).body.results.w;
		assert.equal((await value("expenses")).value, 400.5);
		assert.equal((await value("spent")).value, 440.5);
		assert.equal((await value("spent", "bars")).series[0].points[0][1], 440.5);

		const month = previousMonth(today.slice(0, 7));
		await h.sql`DELETE FROM expenses WHERE device_id = ${vehicle}`;
		await h.sql`DELETE FROM refuels WHERE device_id = ${vehicle}`;
		await h.sql`INSERT INTO expenses (device_id, category, day, amount) VALUES (${vehicle}, 'fines', ${`${month}-05`}, 87)`;
		const summary = (await h.api("GET", `/api/summary/${month}`, { token: anna.token })).body;
		assert.deepEqual([summary.devices[0].expenses, summary.devices[0].spent, summary.totals.spent, summary.previous.spent], [87, 87, 87, null]);
		// An expense alone is enough for the notification
		assert.equal(await sendMonthlySummaries(h.server.ctx, new Date(`${today.slice(0, 7)}-15T12:00:00Z`)), 1);

		const copy = (await h.api("GET", "/api/account/export", { token: anna.token })).body;
		assert.deepEqual(copy.expenses, [{ deviceId: vehicle, category: "fines", day: `${month}-05`, amount: 87, odometerKm: null, note: "" }]);
		await h.api("DELETE", `/api/devices/${vehicle}`, { token: anna.token });
		assert.equal((await h.sql`SELECT 1 FROM expenses`).length, 0);
	});
});
