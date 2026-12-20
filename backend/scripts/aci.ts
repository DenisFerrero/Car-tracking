import fs from "node:fs";
import { z } from "zod";
import { readSecretFiles } from "../src/config.ts";
import { connect, migrate } from "../src/db.ts";
import { AciError, parseAciFiles, replaceAciYear } from "../src/services/aci.ts";

// Loads the ACI tables of a year (costs per km of each model). The input is either the tables
// of the Gazzetta Ufficiale as text (pdftotext -layout of each PDF, all of them at once) or a
// CSV with `;` and a header make;model;fuel;wear;cost. The rows of that year are replaced; the
// owners search the latest year from the costs of their vehicle.
// Usage: npm run aci -- <year> [file ...]   (without files: the standard input)

const [yearText, ...files] = process.argv.slice(2);
const year = Number(yearText);
const env = z.object({ DATABASE_URL: z.string().url() }).safeParse(readSecretFiles(process.env));
if (!Number.isInteger(year) || year < 2000 || year > 2100 || !env.success) {
	console.error("Usage: npm run aci -- <year> [tables.txt ... | file.csv]   (standard input without files; DATABASE_URL must be set)");
	process.exit(1);
}

let rows;
try {
	rows = parseAciFiles((files.length ? files : [0]).map(file => fs.readFileSync(file, "utf8")));
} catch (error) {
	if (!(error instanceof AciError)) throw error;
	console.error(error.message);
	process.exit(1);
}

const sql = connect(env.data.DATABASE_URL);
try {
	await migrate(sql, () => {});
	const replaced = await replaceAciYear(sql, year, rows);
	console.log(`ACI ${year}: ${rows.length} models loaded${replaced ? `, ${replaced} replaced` : ""}`);
} finally {
	await sql.end();
}
