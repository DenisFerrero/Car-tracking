import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { lockCount } from "../db.ts";
import { badRequest, notFound, parse } from "../http/errors.ts";
import { requireVehicle } from "../services/access.ts";
import type { DeviceKind } from "../services/access.ts";
import { energyUnit } from "../services/costs.ts";
import type { FuelType } from "../services/costs.ts";
import { daysOf, today } from "../services/daily.ts";
import { EXPENSE_CATEGORIES, loadExpenses, spending, toExpensesCsv } from "../services/expenses.ts";
import { deviceName } from "../services/notifier.ts";
import { loadRefuels } from "../services/refuels.ts";
import { odometer } from "../services/vehicle.ts";
import { idParams } from "./devices.ts";

// Expenses of a vehicle (owner, trackers and vehicles), a year at a time together with its
// refuels: the money really spent, the cost per km, the file for a spreadsheet.

export const MAX_EXPENSES = 5000;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => !Number.isNaN(Date.parse(value)) && value >= "2000-01-01", "invalid date");
const fields = {
	category: z.enum(EXPENSE_CATEGORIES),
	day,
	amount: z.number().finite().min(0.01).max(100_000),
	odometerKm: z.number().int().min(0).max(5_000_000).nullable(),
	note: z.string().trim().max(200)
};
const newExpense = z.strictObject({
	...fields,
	day: day.optional(),
	odometerKm: fields.odometerKm.default(null),
	note: fields.note.default("")
});
const changes = z.strictObject(fields).partial();
const yearQuery = z.strictObject({ year: z.coerce.number().int().min(2000).max(2100).optional() });

export function registerExpenseRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql } = ctx;
	const tz = ctx.config.TIMEZONE;

	/** Expenses and refuels of a year (default the current one) */
	const yearOf = async (id: number, wanted: number | undefined) => {
		const current = Number((await today(sql, tz)).slice(0, 4));
		const year = wanted ?? current;
		const period = { from: `${year}-01-01`, to: `${year}-12-31` };
		return {
			current,
			year,
			period,
			expenses: await loadExpenses(sql, id, period),
			refuels: (await loadRefuels(sql, id)).filter(item => item.day >= period.from && item.day <= period.to)
		};
	};
	const fuelOf = async (id: number) => {
		const [row] = await sql<{ fuelType: FuelType | null }[]>`SELECT fuel_type AS "fuelType" FROM devices WHERE id = ${id}`;
		return energyUnit(row!.fuelType);
	};

	const present = async (device: { id: number; kind: DeviceKind }, wanted?: number) => {
		const { current, year, period, expenses, refuels } = await yearOf(device.id, wanted);
		const days = await daysOf(sql, tz, device, period.from, period.to);
		const [first] = await sql<{ year: number | null }[]>`
			SELECT extract(year FROM LEAST((SELECT min(day) FROM expenses WHERE device_id = ${device.id}),
				(SELECT min(day) FROM refuels WHERE device_id = ${device.id})))::int AS year`;
		return {
			year,
			/** Years that can be opened: from the first amount entered to the current one */
			firstYear: Math.min(first!.year ?? current, current),
			lastYear: current,
			expenses,
			...spending(expenses, refuels, days.reduce((sum, item) => sum + item.distanceKm, 0)),
			energyUnit: await fuelOf(device.id),
			odometerKm: await odometer(sql, tz, device)
		};
	};

	/** An expense of a vehicle of the user, else 404 */
	const load = async (request: { params: unknown; auth: { user: Parameters<typeof requireVehicle>[1] } | null }) => {
		const { id } = parse(idParams, request.params);
		const [row] = await sql<{ id: number; device_id: number; day: string }[]>`
			SELECT id, device_id, to_char(day, 'YYYY-MM-DD') AS day FROM expenses WHERE id = ${id}`;
		if (!row) throw notFound("Expense not found");
		const access = await requireVehicle(sql, request.auth!.user, row.device_id).catch(() => {
			throw notFound("Expense not found");
		});
		return { id: row.id, day: row.day, device: { id: row.device_id, kind: access.kind } };
	};

	const notFuture = async (value: string | undefined) => {
		if (value !== undefined && value > await today(sql, tz)) throw badRequest("An expense can't be in the future", "expense_future");
	};

	app.get("/api/devices/:id/expenses", async (request) => {
		const { id } = parse(idParams, request.params);
		const { year } = parse(yearQuery, request.query);
		const access = await requireVehicle(sql, request.auth!.user, id);
		return present({ id, kind: access.kind }, year);
	});

	/** Expenses and refuels of the year for a spreadsheet */
	app.get("/api/devices/:id/expenses/export", async (request, reply) => {
		const { id } = parse(idParams, request.params);
		const query = parse(yearQuery, request.query);
		await requireVehicle(sql, request.auth!.user, id);
		const { year, expenses, refuels } = await yearOf(id, query.year);
		const [device] = await sql<{ name: string; imei: string | null }[]>`SELECT name, imei FROM devices WHERE id = ${id}`;
		reply.header("content-type", "text/csv; charset=utf-8");
		reply.header("content-disposition", `attachment; filename="${deviceName(device!).replace(/[^\w.-]+/g, "_")}-${year}.csv"`);
		return toExpensesCsv(expenses, refuels, request.auth!.user.locale, await fuelOf(id) === "kWh");
	});

	/** The answers of the changes show the year of the expense */
	app.post("/api/devices/:id/expenses", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(newExpense, request.body);
		const access = await requireVehicle(sql, request.auth!.user, id);
		await notFuture(body.day);
		const on = body.day ?? await today(sql, tz);
		await sql.begin(async tx => {
			await lockCount(tx, id);
			const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM expenses WHERE device_id = ${id}`;
			if (count!.count >= MAX_EXPENSES) throw badRequest(`At most ${MAX_EXPENSES} expenses`, "too_many_expenses");
			await tx`
				INSERT INTO expenses (device_id, category, day, amount, odometer_km, note)
				VALUES (${id}, ${body.category}, ${on}, ${body.amount}, ${body.odometerKm}, ${body.note})`;
		});
		return present({ id, kind: access.kind }, Number(on.slice(0, 4)));
	});

	app.patch("/api/expenses/:id", async (request) => {
		const body = parse(changes, request.body);
		const { id, day: before, device } = await load(request);
		await notFuture(body.day);
		await sql`
			UPDATE expenses SET category = COALESCE(${body.category ?? null}, category), day = COALESCE(${body.day ?? null}, day),
				amount = COALESCE(${body.amount ?? null}, amount), note = COALESCE(${body.note ?? null}, note),
				odometer_km = ${body.odometerKm === undefined ? sql`odometer_km` : body.odometerKm}
			WHERE id = ${id}`;
		return present(device, Number((body.day ?? before).slice(0, 4)));
	});

	app.delete("/api/expenses/:id", async (request) => {
		const { id, day: before, device } = await load(request);
		await sql`DELETE FROM expenses WHERE id = ${id}`;
		return present(device, Number(before.slice(0, 4)));
	});
}
