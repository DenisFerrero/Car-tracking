import type { Sql } from "../db.ts";
import type { FuelType } from "./costs.ts";

// Costs per km of the ACI tables (aci_costs): every December the Gazzetta Ufficiale publishes
// them as PDFs, one per fuel; the administrator turns them into text (pdftotext -layout) or a
// CSV and loads them with scripts/aci.ts, which replaces the rows of that year. The PDFs give
// only the total cost per km at 15,000 km a year, fuel included: the app proposes it as mileage
// allowance, and the wear as that cost minus the fuel of the vehicle (its consumption and
// price). The owner confirms the value and its date.

export interface AciRow {
	make: string;
	model: string;
	fuelType: FuelType | null;
	/** €/km without fuel */
	wear: number | null;
	/** €/km in all, fuel included */
	cost: number | null;
}

export class AciError extends Error {}

export const ACI_MAX_RESULTS = 30;

/** Fuel names in Italian (as in the ACI tables) and in English */
const FUELS: Record<string, FuelType> = {
	benzina: "petrol", petrol: "petrol", gasolio: "diesel", diesel: "diesel", gpl: "lpg", lpg: "lpg",
	ibrida: "hybrid", hybrid: "hybrid", elettrica: "electric", electric: "electric"
};

/** Cells of a line with `;`, as Excel writes them: quoted when they hold `;` or quotes ("") */
const splitCells = (line: string): string[] =>
	[...line.matchAll(/(?:^|;)\s*(?:"((?:[^"]|"")*)"|([^;]*))/g)].map(match => (match[1]?.replaceAll("\"\"", "\"") ?? match[2]!).trim());

/**
 * CSV with `;` and a header: make;model;fuel;wear;cost. Fuel may be empty, one of wear and cost
 * too; decimal comma or point. Every error is listed with its line, nothing is loaded.
 */
export function parseAciCsv (text: string): AciRow[] {
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	const header = splitCells(lines[0]!).map(cell => cell.toLowerCase());
	if (!["make", "marca"].includes(header[0] ?? "")) throw new AciError("Line 1: header make;model;fuel;wear;cost expected");
	const rows: AciRow[] = [];
	const errors: string[] = [];
	lines.forEach((line, index) => {
		if (index === 0 || line.trim() === "") return;
		const cells = splitCells(line);
		const [make = "", model = "", fuel = "", wear = "", cost = ""] = cells;
		const number = (value: string) => {
			if (value === "") return null;
			const parsed = Number(value.replace(",", "."));
			return Number.isFinite(parsed) && parsed >= 0 && parsed <= 10 ? parsed : Number.NaN;
		};
		const row = { make, model, fuelType: fuel === "" ? null : Object.hasOwn(FUELS, fuel.toLowerCase()) ? FUELS[fuel.toLowerCase()] : undefined, wear: number(wear), cost: number(cost) };
		const problem = cells.length > 5 ? "too many columns"
			: make === "" || model === "" ? "make and model needed"
			: make.length > 60 || model.length > 120 ? "make or model too long"
			: row.fuelType === undefined ? `unknown fuel "${fuel}"`
			: Number.isNaN(row.wear) || Number.isNaN(row.cost) ? "wear and cost: €/km between 0 and 10"
			: row.wear === null && row.cost === null ? "wear or cost needed"
			: null;
		if (problem) errors.push(`Line ${index + 1}: ${problem}`);
		else rows.push(row as AciRow);
	});
	if (errors.length) throw new AciError([...errors.slice(0, 20), ...errors.length > 20 ? [`... ${errors.length - 20} more`] : []].join("\n"));
	if (!rows.length) throw new AciError("No models in the file");
	return rows;
}

/** Fuel of a table from its title, e.g. "AUTOVEICOLI A GASOLIO IN PRODUZIONE" */
function tableFuel (title: string): FuelType | "lpg_or_methane" {
	if (/GPL|METANO/.test(title)) return "lpg_or_methane";
	if (/IBRID/.test(title)) return "hybrid";
	if (/ELETTRIC/.test(title)) return "electric";
	if (/GASOLIO/.test(title)) return "diesel";
	if (/BENZINA/.test(title)) return "petrol";
	throw new AciError(`Unknown table "${title.trim()}"`);
}

/**
 * Tables of the Gazzetta Ufficiale as text (pdftotext -layout, any number of files one after
 * the other): the title of each page gives the fuel, each row ID, make, model and cost per km.
 * Make and model are split by two spaces or more; when the PDF leaves one, by the longest make
 * met in the other rows (the first word when unknown: the search looks at both anyway).
 */
export function parseAciTables (text: string): AciRow[] {
	const pattern = /^\s*(?:\d{3,6}\s+)?(\S.*?\S)\s+(\d{1,2},\d{4})(?:\s+[\d.]+,\d{2}){3,4}\s*$/;
	const found: { fuel: ReturnType<typeof tableFuel>; name: string; cost: number }[] = [];
	let fuel: ReturnType<typeof tableFuel> | null = null;
	for (const line of text.split(/\r?\n/)) {
		const title = /^\s*AUTOVEICOLI\s+(.*)$/.exec(line);
		if (title) fuel = tableFuel(title[1]!);
		const row = pattern.exec(line);
		if (!row) continue;
		if (!fuel) throw new AciError(`Row before the title of its table: ${line.trim()}`);
		found.push({ fuel, name: row[1]!, cost: Number(row[2]!.replace(",", ".")) });
	}
	if (!found.length) throw new AciError("No models in the tables");
	const makes = new Set(found.map(item => item.name.split(/\s{2,}/)).filter(parts => parts.length === 2).map(parts => parts[0]!));
	const longest = [...makes].sort((a, b) => b.length - a.length);
	return found.map(({ fuel, name, cost }) => {
		const parts = name.split(/\s{2,}/);
		const make = parts.length >= 2 ? parts[0]! : longest.find(known => name.startsWith(`${known} `)) ?? name.split(" ")[0]!;
		const model = (parts.length >= 2 ? parts.slice(1).join(" ") : name.slice(make.length)).trim();
		const fuelType = fuel === "lpg_or_methane" ? (/GPL|BIFUEL/.test(model) ? "lpg" : null) : fuel;
		return { make, model, fuelType, wear: null, cost };
	});
}

/** One CSV, or the tables as text (all the files together: the makes of one help the others) */
export function parseAciFiles (texts: string[]): AciRow[] {
	const csv = texts.filter(text => /^\uFEFF?\s*"?(make|marca)"?\s*;/i.test(text));
	if (csv.length && texts.length > 1) throw new AciError("A CSV goes alone");
	return csv.length ? parseAciCsv(csv[0]!) : parseAciTables(texts.join("\n"));
}

/** The rows of a year replaced by these; how many there were before */
export async function replaceAciYear (sql: Sql, year: number, rows: AciRow[]): Promise<number> {
	return sql.begin(async (tx) => {
		const deleted = await tx`DELETE FROM aci_costs WHERE year = ${year}`;
		for (let start = 0; start < rows.length; start += 1000) {
			const chunk = rows.slice(start, start + 1000)
				.map(row => ({ year, make: row.make, model: row.model, fuel_type: row.fuelType, wear: row.wear, cost: row.cost }));
			await tx`INSERT INTO aci_costs ${tx(chunk)}`;
		}
		return deleted.count;
	});
}

/**
 * Models of the latest year with every word of the search in make or model, those with the fuel
 * of the vehicle first; year null when no table is loaded
 */
export async function searchAci (sql: Sql, query: string, fuelType: FuelType | null) {
	const [latest] = await sql<{ year: number | null }[]>`SELECT max(year) AS year FROM aci_costs`;
	const year = latest!.year;
	const words = query.split(/\s+/).filter(Boolean).slice(0, 8);
	if (year === null || !words.length) return { year, items: [] };
	const matches = words.reduce((condition, word) =>
		sql`${condition} AND (make || ' ' || model) ILIKE ${`%${word.replace(/[\\%_]/g, "\\$&")}%`}`, sql`TRUE`);
	const items = await sql`
		SELECT id, make, model, fuel_type AS "fuelType", wear, cost FROM aci_costs
		WHERE year = ${year} AND ${matches}
		ORDER BY (fuel_type = ${fuelType}) IS TRUE DESC, make, model LIMIT ${ACI_MAX_RESULTS}`;
	return { year, items };
}
