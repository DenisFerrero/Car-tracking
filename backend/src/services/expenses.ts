import type { Sql } from "../db.ts";
import type { Refuel } from "./refuels.ts";

// Expenses of a vehicle other than the fuel. What was really spent is refuels plus expenses,
// kept apart from the costs of the trips (costs.ts): the wear per km of the ACI tables already
// includes maintenance, tyres and insurance, adding the two would count them twice.

export const EXPENSE_CATEGORIES = ["tolls", "parking", "fines", "insurance", "tax", "maintenance", "tyres", "washing", "other"] as const;
export type ExpenseCategory = typeof EXPENSE_CATEGORIES[number];

/** Category of the amount of a deadline marked as done */
export const DEADLINE_CATEGORY: Record<string, ExpenseCategory> = {
	service: "maintenance", inspection: "maintenance", insurance: "insurance", tax: "tax", tyres: "tyres", other: "other"
};

export interface Expense {
	id: number;
	category: ExpenseCategory;
	day: string;
	amount: number;
	odometerKm: number | null;
	note: string;
}

/** Below this distance the cost per km says nothing */
const MIN_KM = 100;

const cents = (value: number) => Math.round(value * 100) / 100;

/** Expenses of a vehicle, newest first; a period includes both its days */
export async function loadExpenses (sql: Sql, deviceId: number, period?: { from: string; to: string }): Promise<Expense[]> {
	return sql<Expense[]>`
		SELECT id, category, to_char(day, 'YYYY-MM-DD') AS day, amount, odometer_km AS "odometerKm", note
		FROM expenses WHERE device_id = ${deviceId}
			${period ? sql`AND day BETWEEN ${period.from}::date AND ${period.to}::date` : sql``}
		ORDER BY day DESC, id DESC`;
}

/** Sum of the amounts known, null when there are none */
export function sumAmounts (amounts: (number | null)[]): number | null {
	const known = amounts.filter((value): value is number => value !== null);
	return known.length ? cents(known.reduce((a, b) => a + b, 0)) : null;
}

/** Really spent in a period: fuel and expenses by category, by month, per km driven */
export function spending (expenses: Expense[], refuels: Refuel[], distanceKm: number) {
	const categories = EXPENSE_CATEGORIES
		.map(category => ({ category, amount: sumAmounts(expenses.filter(item => item.category === category).map(item => item.amount)) }))
		.filter((item): item is { category: ExpenseCategory; amount: number } => item.amount !== null);
	const fuel = sumAmounts(refuels.map(item => item.cost));
	const total = sumAmounts([fuel, ...expenses.map(item => item.amount)]);
	const months = [...new Set([...expenses, ...refuels].map(item => item.day.slice(0, 7)))].sort().reverse().map(month => {
		const own = refuels.filter(item => item.day.startsWith(month));
		const cost = sumAmounts(own.map(item => item.cost));
		return {
			month,
			total: sumAmounts([cost, ...expenses.filter(item => item.day.startsWith(month)).map(item => item.amount)]),
			refuels: { count: own.length, cost }
		};
	});
	return {
		total,
		fuel,
		categories,
		distanceKm: Math.round(distanceKm * 10) / 10,
		perKm: total !== null && distanceKm >= MIN_KM ? Math.round(total / distanceKm * 1000) / 1000 : null,
		months
	};
}

const LABELS: Record<"it" | "en", Record<ExpenseCategory | "fuel" | "charge", string>> = {
	it: {
		tolls: "Pedaggi", parking: "Parcheggi", fines: "Multe", insurance: "Assicurazione", tax: "Bollo", maintenance: "Manutenzione",
		tyres: "Gomme", washing: "Lavaggio", other: "Altro", fuel: "Rifornimento", charge: "Ricarica"
	},
	en: {
		tolls: "Tolls", parking: "Parking", fines: "Fines", insurance: "Insurance", tax: "Road tax", maintenance: "Maintenance",
		tyres: "Tyres", washing: "Washing", other: "Other", fuel: "Refuel", charge: "Charge"
	}
};

/** Expenses and refuels of a period for a spreadsheet, oldest first, in the format of the language */
export function toExpensesCsv (expenses: Expense[], refuels: Refuel[], locale: string | null, electric: boolean): string {
	const it = locale === "it";
	const separator = it ? ";" : ",";
	const money = (value: number | null) => value === null ? "" : it ? value.toFixed(2).replace(".", ",") : value.toFixed(2);
	// Written by people: a spreadsheet would run as a formula what starts like one, the
	// apostrophe keeps it a text
	const text = (value: string) => `"${(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value).replaceAll('"', '""').replace(/[\r\n]+/g, " ")}"`;
	const labels = LABELS[it ? "it" : "en"];
	const rows = [
		...expenses.map(item => ({ day: item.day, label: labels[item.category], amount: item.amount as number | null, km: item.odometerKm, note: item.note })),
		...refuels.map(item => ({ day: item.day, label: labels[electric ? "charge" : "fuel"], amount: item.cost, km: item.odometerKm, note: item.note }))
	].sort((a, b) => a.day.localeCompare(b.day));
	return `\ufeff${[
		(it ? ["Data", "Categoria", "Importo (€)", "Contachilometri (km)", "Note"] : ["Date", "Category", "Amount (€)", "Odometer (km)", "Note"]).join(separator),
		...rows.map(row => [row.day, row.label, money(row.amount), row.km ?? "", text(row.note)].join(separator)),
		[it ? "Totale" : "Total", "", money(sumAmounts(rows.map(row => row.amount)) ?? 0), "", ""].join(separator)
	].join("\r\n")}\r\n`;
}
