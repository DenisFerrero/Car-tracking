import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { STATUS, EVENT } from "../protocol/protocol.ts";
import { runParkings } from "../services/parking.ts";
import { placeLabel } from "../services/places.ts";
import { WidgetUpdates } from "../services/widgets.ts";
import { Harness, SKIP, Tracker, point, sleep, waitFor } from "../test/harness.ts";
import type { Live, User } from "../test/harness.ts";

// Addresses instead of coordinates (Photon, a local server here) and the widget of the home
// screen updated by silent pushes (FCM, a local server here)

test("labels of the places of Photon", () => {
	assert.equal(placeLabel({ street: "Via Roma", housenumber: "12", city: "Torino" }), "Via Roma 12, Torino");
	assert.equal(placeLabel({ street: "Corso Francia", locality: "Collegno" }), "Corso Francia, Collegno");
	assert.equal(placeLabel({ name: "Stazione Porta Nuova", city: "Torino" }), "Stazione Porta Nuova, Torino");
	assert.equal(placeLabel({ name: "Torino", city: "Torino" }), "Torino");
	assert.equal(placeLabel({ district: "Lingotto" }), "Lingotto");
	assert.equal(placeLabel({ state: "Piemonte" }), "Piemonte");
	assert.equal(placeLabel({}), null);
});

test("widget updates: at once, then one per window with the last change at its end; urgent ones sooner", async () => {
	const sent: number[] = [];
	const widgets = new WidgetUpdates({ sendWidget: async id => void sent.push(id) }, 300, 100);
	widgets.touch(1);
	widgets.touch(1);
	widgets.touch(2);
	assert.deepEqual(sent, [1, 2]);
	await sleep(350);
	assert.deepEqual(sent, [1, 2, 1], "the change in the window, at its end");
	// Urgent: after its short gap, instead of the long window waiting
	widgets.touch(1);
	widgets.touch(1, true);
	await sleep(150);
	assert.deepEqual(sent, [1, 2, 1, 1]);
	await sleep(400);
	assert.equal(sent.length, 4, "the long wait replaced");
	// Closed: nothing more
	widgets.touch(1);
	widgets.touch(1);
	widgets.close();
	await sleep(350);
	assert.equal(sent.length, 5);
	new WidgetUpdates(null).touch(1);
});

describe("addresses and widget", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let bruno: User;
	let car: number;
	let tracker: Tracker;
	let annaLive: Live;
	let photon: http.Server;
	let google: http.Server;
	const asked: string[] = [];
	let photonStatus = 200;
	let photonDelay = 0;
	// Languages imported in the Photon
	let languages = new Set(["it", "en"]);
	let inFlight = 0;
	let maxInFlight = 0;
	const fcm: { token: string; data: { c: string }; android: { priority: string } }[] = [];
	const IMEI = "860000000000801";
	const key = crypto.randomBytes(32);
	const phone = { kind: "fcm", token: "fcm-token-of-anna-phone-0123456789", key: key.toString("base64"), locale: "it" };

	const open = (sealed: string) => {
		const data = Buffer.from(sealed, "base64");
		const decipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
		decipher.setAuthTag(data.subarray(data.length - 16));
		return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]).toString("utf8"));
	};
	const pushed = () => fcm.filter(message => message.token === phone.token).map(message => ({ ...open(message.data.c), priority: message.android.priority }));
	const secondsAgo = (seconds: number) => new Date(Math.floor(Date.now() / 1000 - seconds) * 1000);

	before(async () => {
		// Photon: a street for every point, the town in the language asked; nothing at the North Pole
		photon = http.createServer((request, response) => {
			const url = new URL(request.url!, "http://photon");
			asked.push(url.search);
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			setTimeout(() => {
				inFlight--;
				const lat = Number(url.searchParams.get("lat"));
				const lang = url.searchParams.get("lang");
				if (lang && !languages.has(lang)) {
					response.writeHead(400, { "content-type": "application/json" });
					response.end(JSON.stringify({ lang: [{ message: "Language is not supported" }] }));
					return;
				}
				const features = lat > 89 ? [] : [{ properties: { street: `Via ${lat.toFixed(4)}`, housenumber: "1", city: url.searchParams.get("lang") === "en" ? "Turin" : "Torino" } }];
				response.writeHead(photonStatus, { "content-type": "application/json" });
				response.end(JSON.stringify({ type: "FeatureCollection", features }));
			}, photonDelay);
		});
		await new Promise<void>(resolve => photon.listen(0, "127.0.0.1", resolve));
		google = http.createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", chunk => chunks.push(chunk));
			request.on("end", () => {
				if (request.url === "/token") {
					response.end(JSON.stringify({ access_token: "oauth-token", expires_in: 3600 }));
					return;
				}
				fcm.push((JSON.parse(Buffer.concat(chunks).toString()) as { message: typeof fcm[number] }).message);
				response.end("{}");
			});
		});
		await new Promise<void>(resolve => google.listen(0, "127.0.0.1", resolve));
		const fake = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
		const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
		h = await Harness.start({
			GEOCODING_URL: `http://127.0.0.1:${(photon.address() as AddressInfo).port}/`,
			FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: "cars-1", client_email: "push@cars-1.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }),
			FCM_APP: JSON.stringify({
				project_info: { project_number: "123456", project_id: "cars-1" },
				client: [{ client_info: { mobilesdk_app_id: "1:123456:android:abc", android_client_info: { package_name: "io.github.denisferrero.cartracking" } }, api_key: [{ current_key: "AIza-key" }] }]
			}),
			FCM_TOKEN_URL: `${fake}/token`, FCM_API_URL: fake
		});
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.sql`UPDATE users SET locale = 'it' WHERE id = ${anna.id}`;
		await h.sql`UPDATE users SET locale = 'en' WHERE id = ${bruno.id}`;
		await h.befriend(anna, bruno);
		car = await h.claim(anna, IMEI, "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		tracker = await Tracker.connect(h, IMEI);
		await tracker.hello();
		annaLive = await h.live(anna.token);
	});
	after(async () => {
		annaLive?.close();
		await tracker?.close();
		await h?.close();
		photon?.close();
		google?.close();
	});

	test("the address of a point: in the language of the user, kept; nothing found asked again a day later", async () => {
		const place = async (user: User, lat: number, lon: number) => (await h.api("GET", `/api/places?lat=${lat}&lon=${lon}`, { token: user.token })).body.address;
		assert.equal(await place(anna, 45.07001, 7.68), "Via 45.0700 1, Torino");
		assert.equal(await place(bruno, 45.07, 7.68), "Via 45.0700 1, Turin");
		const before = asked.length;
		// About 10 m away: the same point, from the database
		assert.equal(await place(anna, 45.07004, 7.68003), "Via 45.0700 1, Torino");
		assert.equal(asked.length, before);
		assert.equal((await h.api("GET", "/api/places?lat=91&lon=7", { token: anna.token })).status, 400);

		assert.equal(await place(anna, 89.5, 0), null);
		assert.equal(await place(anna, 89.5, 0), null);
		assert.equal(asked.length, before + 1, "nothing found: not asked again at once");
		await h.sql`UPDATE places SET resolved_at = now() - interval '2 days' WHERE label IS NULL`;
		await place(anna, 89.5, 0);
		assert.equal(asked.length, before + 2);

		// Photon down: no address, nothing kept
		photonStatus = 500;
		assert.equal(await place(anna, 44.1, 8), null);
		photonStatus = 200;
		assert.equal(await place(anna, 44.1, 8), "Via 44.1000 1, Torino");

		// Too slow for the budget: null now, known the next time; a few requests at a time
		photonDelay = 150;
		const places = h.server.ctx.places;
		const points = Array.from({ length: 10 }, (_, i) => ({ lat: 43 + i / 100, lon: 11 }));
		assert.deepEqual(await places.addresses(points, "it", 20), points.map(() => null));
		await waitFor(async () => (await h.sql`SELECT 1 FROM places WHERE lat_e4 BETWEEN 430000 AND 431000`).length === 10);
		assert.equal(maxInFlight, 4);
		assert.equal((await places.addresses(points, "it", 20))[9], "Via 43.0900 1, Torino");
		photonDelay = 0;

		// A Photon without Italian: the local names, the language not asked again
		languages = new Set(["en"]);
		const asking = asked.length;
		assert.equal(await place(anna, 46, 8), "Via 46.0000 1, Torino");
		assert.equal(await place(anna, 46.5, 8), "Via 46.5000 1, Torino");
		assert.deepEqual(asked.slice(asking).map(search => new URLSearchParams(search).get("lang")), ["it", null, null]);
		assert.equal(await place(bruno, 46, 8), "Via 46.0000 1, Turin");
		languages = new Set(["it", "en"]);

		await h.sql`UPDATE places SET resolved_at = now() - interval '200 days' WHERE lat_e4 = 441000`;
		await places.purge(30);
		assert.equal((await h.sql`SELECT 1 FROM places WHERE lat_e4 = 441000`).length, 0);
	});

	test("trips and their trip log with the addresses; notifications and pushes with the address", async () => {
		// The phone of Anna, its widget on the car
		assert.equal((await h.api("PUT", "/api/account/push/widget", { token: anna.token, body: { deviceId: car } })).body.error, "push_not_registered");
		assert.equal((await h.api("PUT", "/api/account/push", { token: anna.token, body: phone })).status, 200);

		const start = Date.now() - 30 * 60e3;
		const sent = tracker.send([0, 1, 2, 3].map(n => point(new Date(Math.floor(start / 1000) * 1000 + n * 60e3), 45.1 + n * 0.002, 7.6,
			n === 3 ? { speed: 0, status: STATUS.ENGINE_OFF } : {})));
		await waitFor(() => tracker.confirmed() === sent);
		const period = `from=${encodeURIComponent(new Date(start - 60e3).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}`;
		const [trip] = (await h.api("GET", `/api/devices/${car}/trips?${period}`, { token: anna.token })).body.trips;
		assert.deepEqual([trip.startAddress, trip.endAddress], ["Via 45.1000 1, Torino", "Via 45.1060 1, Torino"]);
		const month = new Date(start).toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 7);
		const csv: string = (await h.api("GET", `/api/devices/${car}/logbook?month=${month}`, { token: anna.token })).body;
		assert.match(csv.split("\r\n")[0]!, /^Data;Partenza;Arrivo;Da;A;Km/);
		assert.match(csv, /;"Via 45\.1000 1, Torino";"Via 45\.1060 1, Torino";/);

		// A crash: the address in the inbox and under the text of the push
		const crash = tracker.send([point(secondsAgo(5), 45.2, 7.6, { status: STATUS.ALARM, events: EVENT.CRASH })]);
		await waitFor(() => tracker.confirmed() === crash);
		await waitFor(() => annaLive.of("notification").some(item => item.notification.kind === "crash"));
		const notice = annaLive.of("notification").find(item => item.notification.kind === "crash")!;
		assert.equal(notice.notification.data.address, "Via 45.2000 1, Torino");
		await waitFor(() => pushed().some(message => message.kind === "crash"));
		assert.match(pushed().find(message => message.kind === "crash")!.body, /\nVia 45\.2000 1, Torino$/);
	});

	test("the widget of a phone: silent pushes when its car changes, only to who still sees it", async () => {
		const set = (token: string, deviceId: number | null) => h.api("PUT", "/api/account/push/widget", { token, body: { deviceId } });
		assert.equal((await set(anna.token, 999999)).status, 404);
		assert.equal((await set(anna.token, car)).status, 200);
		// A new token of the phone: the car of the widget stays
		await h.api("PUT", "/api/account/push", { token: anna.token, body: { ...phone, locale: "en" } });
		const [target] = await h.sql<{ widget_device_id: number }[]>`SELECT widget_device_id FROM push_targets`;
		assert.equal(target!.widget_device_id, car);

		const widgetPushes = () => pushed().filter(message => message.kind === "widget");
		const count = widgetPushes().length;
		await h.server.ctx.push.sendWidget(car);
		await waitFor(() => widgetPushes().length === count + 1);
		assert.deepEqual(widgetPushes().at(-1), { id: 0, kind: "widget", deviceId: car, priority: "normal" });
		await h.server.ctx.push.sendWidget(car + 1);
		assert.equal(widgetPushes().length, count + 1);

		// What changes the car: points, the engine off, the parking (started, ended, left)
		const touched: [number, boolean][] = [];
		const widgets = h.server.ctx.widgets;
		h.server.ctx.widgets = { touch: (id: number, urgent = false) => void touched.push([id, urgent]), close: () => {} } as never;
		try {
			// A point on the move (confirmed with the next one), then the engine off
			tracker.send([point(secondsAgo(120), 45.3, 7.6)]);
			const off = tracker.send([point(secondsAgo(60), 45.3, 7.6, { speed: 0, status: STATUS.ENGINE_OFF })]);
			await waitFor(() => tracker.confirmed() === off);
			assert.deepEqual(touched, [[car, false], [car, true]]);
			await h.api("PUT", `/api/devices/${car}/parking`, { token: anna.token, body: { expiresAt: null, remindMinutes: 0, note: "" } });
			await h.api("DELETE", `/api/devices/${car}/parking`, { token: anna.token });
			assert.deepEqual(touched.slice(2), [[car, true], [car, true]]);
			// Parked again, then the car leaves: the parking ends by itself
			await h.api("PUT", `/api/devices/${car}/parking`, { token: anna.token, body: { expiresAt: null, remindMinutes: 0, note: "" } });
			await h.sql`UPDATE parkings SET started_at = now() - interval '1 hour' WHERE device_id = ${car} AND ended_at IS NULL`;
			// On the move again: saved (confirmed later, with the next frames)
			tracker.send([point(secondsAgo(2), 45.31, 7.6, { speed: 40 })]);
			await waitFor(async () => (await h.sql`SELECT 1 FROM positions WHERE device_id = ${car} AND lat = 45.31`).length === 1);
			touched.length = 0;
			await runParkings(h.server.ctx);
			// The point itself may touch it too, a moment after it is saved (not urgent)
			assert.deepEqual(touched.filter(([, urgent]) => urgent), [[car, true]]);
			// An expired parking
			await h.api("PUT", `/api/devices/${car}/parking`, { token: anna.token, body: { expiresAt: new Date(Date.now() + 60e3).toISOString(), remindMinutes: 0, note: "" } });
			await h.sql`UPDATE parkings SET expires_at = now() - interval '1 minute' WHERE device_id = ${car} AND ended_at IS NULL`;
			touched.length = 0;
			await runParkings(h.server.ctx);
			assert.ok(touched.some(([id, urgent]) => id === car && urgent));
		} finally {
			h.server.ctx.widgets = widgets;
		}

		// Bruno's widget on the shared car: nothing after the share ends
		await h.api("PUT", "/api/account/push", { token: bruno.token, body: { ...phone, token: "fcm-token-of-bruno-phone-0123456789" } });
		assert.equal((await set(bruno.token, car)).status, 200);
		await h.sql`UPDATE device_users SET expires_at = now() - interval '1 minute' WHERE device_id = ${car} AND user_id = ${bruno.id}`;
		const before = fcm.length;
		await h.server.ctx.push.sendWidget(car);
		await waitFor(() => fcm.length > before);
		await sleep(200);
		assert.deepEqual(fcm.slice(before).map(message => message.token), [phone.token], JSON.stringify(fcm.slice(before).map(m => open(m.data.c))));
		assert.equal((await set(anna.token, null)).status, 200);
	});

	test("a crowd of addresses waits up to a limit; an alarm goes ahead of them", async () => {
		const places = h.server.ctx.places;
		asked.length = 0;
		photonStatus = 200;
		photonDelay = 200;
		// 4 asked, 1000 waiting, the others without an address for now
		const crowd = Array.from({ length: 1010 }, (_, i) => ({ lat: 40 + i / 1000, lon: 9 }));
		assert.ok((await places.addresses(crowd, "it", 0)).every(label => label === null));
		// Even a point already waiting at the end of the queue
		const last = crowd[1003]!;
		assert.equal(await places.quickAddress(last.lat, last.lon, "it", 3000), "Via 41.0030 1, Torino");
		assert.ok(asked.length < 50, `${asked.length} asked before the alarm`);
		photonDelay = 0;
		const stored = async () => (await h.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM places WHERE lon_e4 = 90000 AND lat_e4 BETWEEN 400000 AND 410090`)[0]!.count;
		await waitFor(async () => await stored() === 1004, 20_000);
		await sleep(100);
		assert.equal(await stored(), 1004);
	});
});
