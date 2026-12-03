import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import zlib from "node:zlib";
import pino from "pino";
import type { FastifyBaseLogger } from "fastify";
import { Harness, SKIP, waitFor } from "../test/harness.ts";
import { Cells } from "./cells.ts";

// Position of the cells: OpenCelliD downloaded by the server, then the API for the missing
// cells. OpenCelliD and the API are a local server.

const silent = pino({ level: "silent" }) as FastifyBaseLogger;
const DAY = 86400e3;

const CSV = [
	"radio,mcc,net,area,cell,unit,lon,lat,range,samples,changeable,created,updated,averageSignal",
	"LTE,222,1,16001,123456789,0,9.19,45.46,1200,40,1,1600000000,1700000000,0",
	// The same cell on another radio, seen less: ignored
	"GSM,222,1,16001,123456789,0,10.0,46.0,3000,2,1,1600000000,1700000000,0",
	"LTE,222,10,500,77,0,12.49,41.89,800,5,1,1600000000,1700000000,0",
	// Another country, invalid numbers, out of range
	"LTE,208,1,1,1,0,2.35,48.85,500,3,1,1600000000,1700000000,0",
	"LTE,222,x,1,2,0,9,45,500,3,1,1600000000,1700000000,0",
	"LTE,222,1,1,3,0,9,95,500,3,1,1600000000,1700000000,0"
].join("\n");

describe("position of the cells", { skip: SKIP }, () => {
	let h: Harness;
	let server: http.Server;
	let base: string;
	const requests: string[] = [];
	let download: () => { status: number; body: Buffer } = () => ({ status: 200, body: Buffer.from("INVALID_TOKEN") });

	before(async () => {
		server = http.createServer((request, response) => {
			requests.push(request.url!);
			if (request.url!.startsWith("/geolocate")) {
				let body = "";
				request.on("data", chunk => body += chunk);
				request.on("end", () => {
					const cell = JSON.parse(body).cellTowers[0];
					response.writeHead(cell.cellId === 999 ? 200 : 404, { "content-type": "application/json" });
					response.end(cell.cellId === 999 ? JSON.stringify({ location: { lat: 44.49, lng: 11.34 }, accuracy: 2000 }) : "{}");
				});
				return;
			}
			const answer = download();
			response.writeHead(answer.status, { "content-type": "application/octet-stream" });
			response.end(answer.body);
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		h = await Harness.start();
	});
	after(async () => {
		await h?.close();
		server?.close();
	});

	const settings = (token: string, autoDays = 90) => ({ token, mcc: ["222"], refreshDays: 30, autoDays, url: `${base}/ocid/downloads` });
	const cached = async (id: number) =>
		(await h.sql<{ lat: number | null; accuracy: number | null }[]>`SELECT lat, accuracy FROM cells WHERE cell_id = ${id}`)[0];

	test("download of the countries: errors tried again the next day, a copy each month", async () => {
		assert.equal(await new Cells(h.sql, silent, "", settings("")).refreshIfStale(), 0);
		const cells = new Cells(h.sql, silent, "", settings("secret-token"));
		const now = Date.now();

		// Wrong token: a text instead of the file
		assert.equal(await cells.refreshIfStale(now), 0);
		assert.match(requests.at(-1)!, /^\/ocid\/downloads\?token=secret-token&type=mcc&file=222\.csv\.gz$/);
		const [failed] = await h.sql<{ error: string; imported_at: Date | null }[]>`SELECT error, imported_at FROM opencellid_imports WHERE mcc = 222`;
		assert.deepEqual([failed!.error, failed!.imported_at], ["Not a gzip file: INVALID_TOKEN", null]);
		const count = requests.length;
		assert.equal(await cells.refreshIfStale(now + 3600e3), 0);
		assert.equal(requests.length, count);

		download = () => ({ status: 503, body: Buffer.alloc(0) });
		assert.equal(await cells.refreshIfStale(now + 2 * DAY), 0);
		await h.sql`UPDATE opencellid_imports SET attempted_at = now() - interval '2 days'`;
		download = () => ({ status: 200, body: zlib.gzipSync(CSV.split("\n")[0]!) });
		assert.equal(await cells.refreshIfStale(), 0);
		assert.equal((await h.sql`SELECT error FROM opencellid_imports`)[0]!.error, "No cells in the file");

		await h.sql`UPDATE opencellid_imports SET attempted_at = now() - interval '2 days'`;
		download = () => ({ status: 200, body: zlib.gzipSync(CSV) });
		const [importing, again] = await Promise.all([cells.refreshIfStale(), cells.refreshIfStale()]);
		assert.deepEqual([importing, again], [2, 0]);
		const rows = await h.sql`SELECT mnc, area, cell_id, lat, range, samples FROM opencellid_cells ORDER BY cell_id`;
		assert.deepEqual(rows.map(row => [row.mnc, row.area, row.cell_id, row.lat, row.range, row.samples]),
			[[10, 500, 77, 41.89, 800, 5], [1, 16001, 123456789, 45.46, 1200, 40]]);
		const [state] = await h.sql<{ cells: number; error: string | null }[]>`SELECT cells, error FROM opencellid_imports`;
		assert.deepEqual([state!.cells, state!.error], [2, null]);
		// Fresh: not downloaded again before 30 days
		const before = requests.length;
		assert.equal(await cells.refreshIfStale(Date.now() + 10 * DAY), 0);
		assert.equal(requests.length, before);
	});

	test("lookup: the copy first, the API for the missing cells, unknown cells cached", async () => {
		const cells = new Cells(h.sql, silent, `${base}/geolocate`, settings("secret-token"));
		assert.equal(cells.enabled, true);
		assert.equal(new Cells(h.sql, silent, "", settings("")).enabled, false);
		new Cells(h.sql, silent, "", settings("")).resolve({ mcc: 222, mnc: 1, area: 16001, id: 123456789 });

		// An unknown cell cached by the API, now in the copy
		await h.sql`INSERT INTO cells (mcc, mnc, area, cell_id, lat, fetched_at) VALUES (222, 10, 500, 77, NULL, now())`;
		const before = requests.length;
		cells.resolve({ mcc: 222, mnc: 1, area: 16001, id: 123456789 });
		cells.resolve({ mcc: 222, mnc: 10, area: 500, id: 77 });
		await waitFor(async () => (await cached(123456789))?.lat === 45.46 && (await cached(77))?.lat === 41.89);
		assert.equal((await cached(123456789))!.accuracy, 1200);
		assert.equal(requests.length, before, "the copy is enough: nothing sent out");

		cells.resolve({ mcc: 222, mnc: 1, area: 16001, id: 999 });
		cells.resolve({ mcc: 222, mnc: 1, area: 16001, id: 998 });
		await waitFor(async () => (await cached(999))?.lat === 44.49 && (await cached(998)) !== undefined);
		assert.equal((await cached(998))!.lat, null);
		// Known: nothing more; unknown and recent: not asked again
		const count = requests.length;
		cells.resolve({ mcc: 222, mnc: 1, area: 16001, id: 999 });
		cells.resolve({ mcc: 222, mnc: 1, area: 16001, id: 998 });
		await new Promise(resolve => setTimeout(resolve, 100));
		assert.equal(requests.length, count);

		// Only the copy: a missing cell is cached as unknown
		new Cells(h.sql, silent, "", settings("secret-token")).resolve({ mcc: 222, mnc: 1, area: 1, id: 5 });
		await waitFor(async () => (await cached(5)) !== undefined);
		assert.equal((await cached(5))!.lat, null);
	});

	test("countries where the trackers have been: downloaded, then deleted when no longer seen", async () => {
		const files = () => requests.filter(url => url.startsWith("/ocid/")).map(url => new URL(url, base).searchParams.get("file"));
		const countries = async () => (await h.sql<{ mcc: number }[]>`SELECT DISTINCT mcc FROM opencellid_cells ORDER BY mcc`).map(row => row.mcc);

		// Off: a cell in France doesn't add the country
		const off = new Cells(h.sql, silent, "", settings("secret-token", 0));
		off.resolve({ mcc: 208, mnc: 1, area: 1, id: 2 });
		await waitFor(async () => (await cached(2)) !== undefined);
		const before = files().length;
		assert.equal(await off.refreshIfStale(), 0);
		assert.equal(files().length, before);

		// A road trip to France: its cell is unknown until the country is downloaded
		const cells = new Cells(h.sql, silent, "", settings("secret-token"));
		const now = Date.now();
		cells.resolve({ mcc: 208, mnc: 1, area: 1, id: 1 });
		cells.resolve({ mcc: 1, mnc: 1, area: 1, id: 3 });
		cells.resolve({ mcc: 901, mnc: 1, area: 1, id: 4 });
		await waitFor(async () => (await cached(1)) !== undefined && (await cached(3)) !== undefined && (await cached(4)) !== undefined);
		assert.equal((await cached(1))!.lat, null);
		assert.equal(await cells.refreshIfStale(now), 1);
		assert.deepEqual(files().slice(before), ["208.csv.gz"], "no test or international networks");
		assert.deepEqual(await countries(), [208, 222]);
		assert.deepEqual(await cached(1), { lat: 48.85, accuracy: 500 });
		// Seen again later: kept
		cells.resolve({ mcc: 208, mnc: 1, area: 1, id: 1 });
		assert.equal(await cells.refreshIfStale(now + 20 * DAY), 0);
		assert.deepEqual(await countries(), [208, 222]);

		// Not seen for 90 days: deleted; Italy (configured) downloaded again after 30 days
		assert.equal(await cells.refreshIfStale(now + 111 * DAY), 2);
		assert.deepEqual(await countries(), [222]);
		assert.deepEqual((await h.sql`SELECT mcc FROM opencellid_imports`).map(row => row.mcc), [222]);
		assert.equal((await h.sql`SELECT count(*)::int AS n FROM opencellid_countries`)[0]!.n, 0);
	});

	test("no country configured: Italy too arrives with the first cell seen", async () => {
		const countries = async () => (await h.sql<{ mcc: number }[]>`SELECT DISTINCT mcc FROM opencellid_cells ORDER BY mcc`).map(row => row.mcc);
		const cells = new Cells(h.sql, silent, "", { ...settings("secret-token"), mcc: [] });
		assert.equal(await cells.refreshIfStale(), 0);
		assert.deepEqual(await countries(), []);
		// A cell of a point with a fix: only the country
		cells.seen(222);
		// A position found before, changed in the new copy: updated
		await h.sql`UPDATE cells SET lat = 40, accuracy = 9000 WHERE cell_id = 123456789`;
		assert.equal(await cells.refreshIfStale(), 2);
		assert.deepEqual(await countries(), [222]);
		assert.deepEqual(await cached(123456789), { lat: 45.46, accuracy: 1200 });
	});
});
