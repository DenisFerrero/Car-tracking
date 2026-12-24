import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { STATUS } from "../protocol/protocol.ts";
import { readBody, readJson } from "../services/download.ts";
import { italianTime, parsePrices, parseStations } from "../services/stations.ts";
import { Harness, SKIP, Tracker, point, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";

// Fuel stations of the MIMIT: the two files of the morning, the stations near the car, the
// stations where the car stopped (the price of a refuel). The public source is a local server

const REGISTRY = [
	"Estrazione del 2026-12-20",
	"idImpianto|Gestore|Bandiera|Tipo Impianto|Nome Impianto|Indirizzo|Comune|Provincia|Latitudine|Longitudine",
	"101|ROSSI SRL|Agip Eni|Stradale|ENI\tCORSO FRANCIA|CORSO FRANCIA 10  |TORINO|TO|45.0700|7.6800",
	"102|BIANCHI SNC|Q8|Stradale|Q8 VIA ROMA|VIA ROMA 1|TORINO|TO|45.0800|7.6800",
	"103|VERDI SPA|Pompe Bianche|Stradale|LONTANO|SS 1|GENOVA|GE|44.4000|8.9000",
	"104|X|Y|Stradale|SENZA POSIZIONE|-|-|-|0|0",
	"abc|rotta",
	""
].join("\n");

const PRICES = [
	"Estrazione del 2026-12-20",
	"idImpianto|descCarburante|prezzo|isSelf|dtComu",
	"101|Benzina|1.859|1|18/12/2026 20:00:06",
	"101|Benzina|1.999|0|18/12/2026 20:00:06",
	"101|Benzina|1.849|1|19/12/2026 07:30:00",
	"101|Gasolio|1.759|1|19/12/2026 07:30:00",
	"101|HiQ Perform+|2.199|1|19/12/2026 07:30:00",
	"102|Benzina|1.799|1|15/07/2026 08:00:00",
	"102|GPL|0.699|1|15/07/2026 08:00:00",
	"102|Benzina|99|1|15/07/2026 08:00:00",
	"103|Benzina|1.899|1|19/12/2026 07:30:00",
	"999|Benzina|1.5|1|19/12/2026 07:30:00",
	"101|Benzina|1.8|1|ieri"
].join("\r\n");

test("files of the MIMIT: stations in Italy, prices of the vehicle fuels, the last one communicated", () => {
	const { extracted, stations } = parseStations(REGISTRY);
	assert.equal(extracted, "2026-12-20");
	assert.deepEqual(stations.map(station => station.id), [101, 102, 103]);
	assert.deepEqual(stations[0], { id: 101, name: "ENI CORSO FRANCIA", brand: "Agip Eni", address: "CORSO FRANCIA 10", city: "TORINO", lat: 45.07, lon: 7.68 });
	assert.equal(parseStations("nothing").extracted, null);

	const prices = parsePrices(PRICES);
	const of = (station: number, fuel: string, self: boolean) => prices.find(item => item.stationId === station && item.fuel === fuel && item.self === self);
	assert.equal(of(101, "petrol", true)!.price, 1.849);
	assert.equal(of(101, "petrol", false)!.price, 1.999);
	assert.equal(of(101, "diesel", true)!.price, 1.759);
	assert.equal(of(102, "lpg", true)!.price, 0.699);
	assert.equal(of(102, "petrol", true)!.price, 1.799);
	// The premium fuels, the prices out of range and the bad dates are left out
	assert.equal(prices.length, 7);

	// Italian time: winter +1, summer +2
	assert.equal(italianTime("18/12/2026 20:00:06")!.toISOString(), "2026-12-18T19:00:06.000Z");
	assert.equal(italianTime("15/07/2026 08:00:00")!.toISOString(), "2026-07-15T06:00:00.000Z");
	assert.equal(italianTime("2026-07-15"), null);
});

test("a file of real size is read in a moment: meanwhile the server answers nobody", () => {
	const lines = ["Estrazione del 2026-12-20", "idImpianto|descCarburante|prezzo|isSelf|dtComu"];
	for (let i = 0; i < 100_000; i++) {
		const two = (value: number) => String(value).padStart(2, "0");
		lines.push(`${1 + i % 22_000}|Benzina|1.8|${i % 2}|${two(1 + i % 28)}/${two(1 + i % 12)}/2026 ${two(i % 24)}:${two(i % 60)}:00`);
	}
	const csv = lines.join("\n");
	const start = performance.now();
	assert.ok(parsePrices(csv).length > 20_000);
	const ms = performance.now() - start;
	assert.ok(ms < 1500, `${Math.round(ms)} ms`);
});

test("answers of the external services: refused above their limit while they arrive", async () => {
	assert.equal((await readBody(new Response("abc"), 3)).toString(), "abc");
	assert.equal((await readBody(new Response(null), 3)).length, 0);
	assert.deepEqual(await readJson(new Response('{"a":1}'), 100), { a: 1 });
	let sent = 0, cancelled = false;
	const endless = new ReadableStream({
		pull (controller) {
			sent += 1000;
			controller.enqueue(new Uint8Array(1000));
		},
		cancel () { cancelled = true; }
	});
	await assert.rejects(readBody(new Response(endless), 5000), /above 5000 bytes/);
	assert.ok(cancelled && sent < 20_000);
});

describe("fuel stations", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let server: http.Server;
	let car: number;
	let vehicle: number;
	let tracker: Tracker;
	const files = new Map<string, { status: number; body: string }>();
	const IMEI = "860000000000701";

	before(async () => {
		server = http.createServer((request, response) => {
			const file = files.get(request.url!);
			response.writeHead(file?.status ?? 404, { "content-type": "text/csv" });
			response.end(file?.body ?? "");
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/exportCSV/`;
		h = await Harness.start({ FUEL_STATIONS_URL: base });
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
		car = await h.claim(anna, IMEI, "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		vehicle = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Punto", fuelType: "electric" } })).body.id;
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
	});
	after(async () => {
		await tracker?.close();
		await h?.close();
		server?.close();
	});

	test("download: a broken file keeps the stations of before; again only when old", async () => {
		const stations = h.server.ctx.stations;
		assert.equal(stations.enabled, true);
		// Not there yet: logged, nothing stored
		assert.equal(await stations.refreshIfStale(), 0);
		assert.equal(await stations.extracted(), null);

		files.set("/exportCSV/anagrafica_impianti_attivi.csv", { status: 200, body: REGISTRY });
		files.set("/exportCSV/prezzo_alle_8.csv", { status: 200, body: PRICES });
		assert.equal(await stations.refresh(), 3);
		assert.equal(await stations.extracted(), "2026-12-20");
		// Fresh: no download; a retry waits 6 hours after an attempt
		assert.equal(await stations.refreshIfStale(), 0);
		await h.sql`UPDATE fuel_stations_state SET updated_at = now() - interval '1 day'`;
		assert.equal(await stations.refreshIfStale(Date.now() + 1000), 0);
		assert.equal(await stations.refreshIfStale(Date.now() + 7 * 3600e3), 3);

		// A file in another format: the stations of before stay
		files.set("/exportCSV/prezzo_alle_8.csv", { status: 200, body: "Estrazione del 2026-12-21\nnuovo|formato\n1;2;3" });
		await assert.rejects(stations.refresh(), /Unknown format/);
		files.set("/exportCSV/prezzo_alle_8.csv", { status: 500, body: "" });
		await assert.rejects(stations.refresh(), /HTTP 500/);
		// Valid but cut short: most of the prices, then most of the stations missing
		files.set("/exportCSV/prezzo_alle_8.csv", { status: 200, body: PRICES.split("\r\n").slice(0, 3).join("\r\n") });
		await assert.rejects(stations.refresh(), /cut short/);
		files.set("/exportCSV/prezzo_alle_8.csv", { status: 200, body: PRICES });
		files.set("/exportCSV/anagrafica_impianti_attivi.csv", { status: 200, body: REGISTRY.split("\n").slice(0, 3).join("\n") });
		await assert.rejects(stations.refresh(), /cut short/);
		files.set("/exportCSV/anagrafica_impianti_attivi.csv", { status: 200, body: REGISTRY });
		files.set("/exportCSV/prezzo_alle_8.csv", { status: 500, body: "" });
		const [counted] = await h.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM fuel_stations`;
		assert.equal(counted!.count, 3);
	});

	test("stations near the car with the prices of its fuel; where it stopped on a day", async () => {
		const near = async (query = "", user = anna, id = car) => h.api("GET", `/api/devices/${id}/stations${query}`, { token: user.token });
		// No position yet, no fuel known: none
		const empty = (await near()).body;
		assert.deepEqual([empty.enabled, empty.extracted, empty.fuel, empty.position, empty.stations], [true, "2026-12-20", null, null, []]);

		// The car on Corso Francia: stopped at 101 (2 minutes), then on the move past 102
		const now = Math.floor(Date.now() / 1000) * 1000;
		const sent = tracker.send([
			point(new Date(now - 600e3), 45.0701, 7.6801, { speed: 0, status: STATUS.ENGINE_OFF }),
			point(new Date(now - 480e3), 45.0702, 7.6801, { speed: 3 }),
			point(new Date(now - 300e3), 45.0799, 7.6800, { speed: 50 })
		]);
		await waitFor(() => tracker.confirmed() === sent);
		await h.sql`UPDATE devices SET fuel_type = 'hybrid' WHERE id = ${car}`;

		const petrol = (await near()).body;
		assert.equal(petrol.fuel, "petrol");
		assert.deepEqual(petrol.stations.map((station: { id: number }) => station.id), [102, 101]);
		assert.deepEqual([petrol.stations[0].self, petrol.stations[0].served, petrol.stations[0].distanceKm], [1.799, null, 0.01]);
		assert.deepEqual([petrol.stations[1].self, petrol.stations[1].served], [1.849, 1.999]);
		// Another fuel, a larger radius (Genova is far anyway)
		assert.deepEqual((await near("?fuel=lpg&radius=30")).body.stations.map((station: { id: number }) => station.id), [102]);
		assert.equal((await near("?radius=100")).status, 400);
		// Only the owner; an electric vehicle has no fuel
		assert.equal((await near("", bruno)).status, 403);
		assert.equal((await near("", anna, vehicle)).body.fuel, null);

		const day = new Date(now - 600e3).toLocaleDateString("sv-SE", { timeZone: h.server.ctx.config.TIMEZONE });
		const visited = (await h.api("GET", `/api/devices/${car}/stations/visited?day=${day}`, { token: anna.token })).body;
		assert.equal(visited.fuel, "petrol");
		assert.deepEqual(visited.stations.map((station: { id: number }) => station.id), [101]);
		assert.equal(visited.stations[0].self, 1.849);
		assert.equal(new Date(visited.stations[0].visitedAt).getTime(), now - 480e3);
		assert.deepEqual((await h.api("GET", `/api/devices/${car}/stations/visited?day=2026-01-01`, { token: anna.token })).body.stations, []);
		assert.deepEqual((await h.api("GET", `/api/devices/${vehicle}/stations/visited?day=${day}`, { token: anna.token })).body, { fuel: null, stations: [] });
		assert.equal((await h.api("GET", `/api/devices/${car}/stations/visited?day=ieri`, { token: anna.token })).status, 400);
	});
});
