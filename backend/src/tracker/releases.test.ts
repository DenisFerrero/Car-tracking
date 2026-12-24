import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { FW_STATUS, TYPE, VERSION, encodeUpdateCheck } from "../protocol/protocol.ts";
import { resetDailyJobs, runJobs } from "../server.ts";
import { Harness, SKIP, Tracker, sleep, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";

// Automatic firmware updates (UPDATE_CHECK), latest release of the repository (firmware
// images and app), national fuel prices: the public sources are a local server

const IMEI = "860000000000078";
const OTHER_IMEI = "860000000000086";
const SIGNED_IMEI = "860000000000094";

function image (size: number): Buffer {
	const data = crypto.randomBytes(size);
	data[0] = 0xe9;
	return data;
}

const result = (status: number) => Buffer.from([(VERSION << 4) | TYPE.FW_RESULT, status]);

interface Route {
	status?: number;
	type?: string;
	body: string | Buffer;
}

describe("automatic updates, releases, fuel prices", { skip: SKIP }, () => {
	let h: Harness;
	let owner: User;
	let deviceId: number;
	let server: http.Server;
	let base: string;
	const routes = new Map<string, Route>();
	const requests: string[] = [];

	before(async () => {
		server = http.createServer((request, response) => {
			requests.push(request.url!);
			const route = routes.get(request.url!);
			response.writeHead(route?.status ?? (route ? 200 : 404), { "content-type": route?.type ?? "application/json" });
			response.end(route?.body ?? "{}");
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		h = await Harness.start({ GITHUB_REPO: "me/car-tracking", GITHUB_API_URL: base, FUEL_PRICES_URL: `${base}/fuel.csv` });
		owner = await h.onboard("auto@example.com", "Auto");
		deviceId = await h.claim(owner, IMEI);
	});
	after(async () => {
		await h?.close();
		server?.close();
	});

	test("daily check of the tracker: newest image, owner switch, failed image not retried", async () => {
		const firmware = h.server.ctx.firmware;
		const state = () => h.api("GET", `/api/devices/${deviceId}/firmware`, { token: owner.token }).then(response => response.body);
		const tracker = await Tracker.connect(h, IMEI);
		await tracker.hello("2.0.0+lilygo-sim");
		const check = () => tracker.raw(encodeUpdateCheck(tracker.key, tracker.deviceId, tracker.counter++, Math.floor(Date.now() / 1000)));
		assert.deepEqual([(await state()).autoUpdate, (await state()).updateCheckedAt], [true, null]);

		// Nothing newer yet
		check();
		await waitFor(async () => (await state()).updateCheckedAt !== null);
		// The check writes the time first, then looks for a newer image: it must end before the
		// uploads below, or it would offer them
		await sleep(200);
		assert.equal(tracker.offers().length, 0);

		await firmware.upload(image(2000), "2.1.0", "lilygo-sim");
		const newest = (await firmware.upload(image(2000), "2.2.0", "lilygo-sim")).id;
		await firmware.upload(image(2000), "2.9.0", "default");

		// Stopped by the owner
		const off = await h.api("PUT", `/api/devices/${deviceId}/firmware/auto`, { token: owner.token, body: { enabled: false } });
		assert.equal(off.body.autoUpdate, false);
		assert.equal((await h.api("PUT", `/api/devices/${deviceId}/firmware/auto`, { token: owner.token, body: { enabled: "no" } })).status, 400);
		check();
		await sleep(100);
		assert.equal(tracker.offers().length, 0);

		await h.api("PUT", `/api/devices/${deviceId}/firmware/auto`, { token: owner.token, body: { enabled: true } });
		check();
		await waitFor(() => tracker.offers().length === 1);
		assert.equal(tracker.offers()[0]!.version, "2.2.0");
		const update = (await state()).update;
		assert.deepEqual([update.automatic, update.firmwareId], [true, newest]);
		// Already pending: offered again
		check();
		await waitFor(() => tracker.offers().length === 2);

		// Rolled back: the same image is not tried again
		tracker.raw(result(FW_STATUS.INSTALLED));
		await waitFor(async () => (await state()).update.status === "installed");
		await tracker.close();
		const again = await Tracker.connect(h, IMEI);
		await again.hello("2.0.0+lilygo-sim");
		await waitFor(async () => (await state()).update.status === "not_applied");
		again.raw(encodeUpdateCheck(again.key, again.deviceId, again.counter++, Math.floor(Date.now() / 1000)));
		await sleep(100);
		assert.equal(again.offers().length, 0);
		assert.equal(await firmware.autoUpdate(99999), null);
		await again.close();
	});

	test("signed images: offered also with the signature, which must look like one", async () => {
		const firmware = h.server.ctx.firmware;
		const keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
		const data = image(2000);
		const signature = crypto.sign("sha256", data, keys.privateKey);
		await assert.rejects(firmware.upload(image(2000), "3.0.0", "signed", "", "", Buffer.alloc(70, 1)), /ECDSA/);
		await assert.rejects(firmware.upload(image(2000), "3.0.0", "signed", "", "", Buffer.alloc(80, 0x30)), /ECDSA/);
		await firmware.upload(data, "3.0.0", "signed", "", "", signature);

		const id = await h.claim(owner, SIGNED_IMEI);
		const tracker = await Tracker.connect(h, SIGNED_IMEI);
		await tracker.hello("2.9.0+signed");
		tracker.raw(encodeUpdateCheck(tracker.key, tracker.deviceId, tracker.counter++, Math.floor(Date.now() / 1000)));
		await waitFor(() => tracker.signedOffers().length === 1);
		const [offer] = tracker.offers();
		const [signed] = tracker.signedOffers();
		assert.deepEqual([offer!.version, offer!.signature], ["3.0.0", undefined]);
		assert.deepEqual(signed!.sha256, offer!.sha256);
		// The tracker checks the signature of the SHA-256 of the image with the public key
		assert.ok(crypto.verify("sha256", data, keys.publicKey, signed!.signature!));
		// The traffic of a frame is written after it is sent: the tracker can have it first
		const offers = async () => (await h.sql<{ frame_type: number }[]>`
			SELECT frame_type FROM traffic WHERE device_id = ${id} AND NOT uplink AND frame_type IN (${TYPE.FW_OFFER}, ${TYPE.FW_OFFER_SIGNED})`)
			.map(row => row.frame_type).sort((a, b) => a - b);
		await waitFor(async () => (await offers()).length === 2);
		assert.deepEqual(await offers(), [TYPE.FW_OFFER, TYPE.FW_OFFER_SIGNED]);
		await tracker.close();
	});

	test("latest release: firmware images, notification, app version", async () => {
		const asset = (name: string, data: Buffer, digest = `sha256:${crypto.createHash("sha256").update(data).digest("hex")}`) => {
			routes.set(`/download/${name}`, { body: data, type: "application/octet-stream" });
			return { name, size: data.length, browser_download_url: `${base}/download/${name}`, digest };
		};
		const good = image(3000);
		const release = (tag: string, assets: object[]) => routes.set("/repos/me/car-tracking/releases/latest", {
			body: JSON.stringify({ tag_name: tag, name: `Car tracking ${tag}`, html_url: `https://github.com/me/car-tracking/releases/tag/${tag}`, published_at: "2026-11-20T10:00:00Z", assets })
		});
		const releases = h.server.ctx.releases;

		// No release yet, then a failure of GitHub
		assert.equal(await releases.check(), 0);
		routes.set("/repos/me/car-tracking/releases/latest", { status: 500, body: "{}" });
		await assert.rejects(releases.check(), /HTTP 500/);
		release("nightly", []);
		assert.equal(await releases.check(), 0);

		const live = await h.live(owner.token);
		const other = await h.claim(owner, OTHER_IMEI, "Punto");
		const tracker = await Tracker.connect(h, OTHER_IMEI);
		await tracker.hello("2.3.0+lilygo-wifi-sim");
		await tracker.close();
		const signature = crypto.sign("sha256", good, crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
		const unsigned = image(2000);
		release("v2.5.0", [
			asset("firmware-lilygo-sim.bin", good),
			asset("firmware-lilygo-sim.bin.sig", signature),
			asset("firmware-lilygo-wifi-sim.bin", image(2000), "sha256:00"),
			// Signature with a wrong digest: the image waits for the next check
			asset("firmware-lilygo-gps.bin", unsigned),
			asset("firmware-lilygo-gps.bin.sig", signature, "sha256:00"),
			asset("firmware-broken.bin", Buffer.alloc(300)),
			{ name: "firmware-huge.bin", size: 3 * 1024 * 1024, browser_download_url: `${base}/download/huge` },
			asset("checksums.txt", Buffer.from("x")),
			asset("car-tracking-2.5.0.apk", Buffer.from("apk"))
		]);
		const admin = await h.onboard("admin-releases@example.com", "Admin", true);
		assert.deepEqual((await h.api("POST", "/api/admin/releases/check", { token: admin.token })).body, { added: 1 });
		assert.equal((await h.api("POST", "/api/admin/releases/check", { token: owner.token })).status, 403);
		const images = (await h.api("GET", "/api/admin/firmware", { token: admin.token })).body;
		const downloaded = images.find((item: { version: string; variant: string }) => item.version === "2.5.0");
		assert.deepEqual([downloaded.variant, downloaded.notes, downloaded.releaseUrl],
			["lilygo-sim", "Car tracking v2.5.0", "https://github.com/me/car-tracking/releases/tag/v2.5.0"]);
		const [stored] = await h.sql<{ signature: Buffer }[]>`SELECT signature FROM firmware_images WHERE version = '2.5.0'`;
		assert.deepEqual(stored!.signature, signature);
		// Owner of the tracker with that variant: it asks every day, it installs by itself
		await waitFor(() => live.of("notification").some(item => item.notification.kind === "firmware"));
		const notice = live.of("notification").find(item => item.notification.kind === "firmware")!;
		assert.deepEqual([notice.notification.deviceId, notice.notification.data.version, notice.notification.data.automatic], [deviceId, "2.5.0", true]);
		assert.equal(live.of("notification").filter(item => item.notification.kind === "firmware" && item.notification.deviceId === other).length, 0);
		live.close();
		// Already known: nothing downloaded again
		const downloads = requests.filter(url => url.startsWith("/download/firmware-lilygo-sim")).length;
		assert.equal(await releases.check(), 0);
		assert.equal(requests.filter(url => url.startsWith("/download/firmware-lilygo-sim")).length, downloads);

		assert.deepEqual((await h.api("GET", "/api/app/release", { token: owner.token })).body.release, {
			version: "2.5.0", url: "https://github.com/me/car-tracking/releases/tag/v2.5.0",
			apkUrl: `${base}/download/car-tracking-2.5.0.apk`, publishedAt: "2026-11-20T10:00:00.000Z"
		});

		// A pre-release published without its checkbox is "latest" until the pipeline corrects it: no
		// app, no firmware and no notification for who runs the stable version
		const latest = requests.length;
		release("v2.6.0-rc.1", [asset("firmware-lilygo-sim.bin", image(2000)), asset("car-tracking-2.6.0-rc.1.apk", Buffer.from("apk"))]);
		assert.equal(await releases.check(), 0);
		assert.equal(requests.length, latest + 1);
		assert.equal((await h.api("GET", "/api/app/release", { token: owner.token })).body.release.version, "2.5.0");
		assert.equal((await h.sql`SELECT 1 FROM firmware_images WHERE version LIKE '%rc%'`).length, 0);

		// A tracker with a pre-release (installed over USB) gets the stable version, not an older one
		const beta = await Tracker.connect(h, OTHER_IMEI);
		await beta.hello("2.5.0-rc.1+lilygo-sim");
		const offered = (await h.api("GET", `/api/devices/${other}/firmware`, { token: owner.token })).body;
		assert.deepEqual([offered.version, offered.available.map((item: { version: string }) => item.version)], ["2.5.0-rc.1", ["2.5.0"]]);
		await beta.close();

		// A download that fails stops the check (retried at the next one)
		release("v2.6.0", [{ name: "firmware-lilygo-sim.bin", size: 10, browser_download_url: `${base}/download/missing` },
			asset("firmware-lilygo-sim.bin.sig", signature)]);
		await assert.rejects(releases.check(), /HTTP 404/);
		await releases.checkIfDue();
		await releases.checkIfDue();
	});

	test("a release read before its signatures: the image waits, one stored without it gets it", async () => {
		const { firmware, releases } = h.server.ctx;
		const digest = (data: Buffer) => `sha256:${crypto.createHash("sha256").update(data).digest("hex")}`;
		const asset = (name: string, data: Buffer) => {
			routes.set(`/download/${name}`, { body: data, type: "application/octet-stream" });
			return { name, size: data.length, browser_download_url: `${base}/download/${name}`, digest: digest(data) };
		};
		const release = (assets: object[]) => routes.set("/repos/me/car-tracking/releases/latest", {
			body: JSON.stringify({ tag_name: "v4.0.0", html_url: "https://github.com/me/car-tracking/releases/tag/v4.0.0", published_at: "2026-11-20T10:00:00Z", assets })
		});
		const signed = async (variant: string) => (await h.sql<{ signature: Buffer | null }[]>`
			SELECT signature FROM firmware_images WHERE version = '4.0.0' AND variant = ${variant}`)[0]?.signature;
		const key = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
		const data = image(2000), signature = crypto.sign("sha256", data, key);

		const bin = asset("firmware-late.bin", data);
		release([bin]);
		assert.equal(await releases.check(), 0);
		assert.equal(await signed("late"), undefined);
		release([bin, asset("firmware-late.bin.sig", signature)]);
		assert.equal(await releases.check(), 1);
		assert.deepEqual(await signed("late"), signature);

		// Stored without it: added only to the same image, and the update refused is tried again
		const old = await firmware.upload(data, "4.0.0", "early");
		await h.sql`
			INSERT INTO firmware_updates (device_id, firmware_id, status, finished_at) VALUES (${deviceId}, ${old.id}, 'refused', now())
			ON CONFLICT (device_id) DO UPDATE SET firmware_id = excluded.firmware_id, status = excluded.status, finished_at = now()`;
		assert.equal(await firmware.addSignature(data, "4.0.0", "early", Buffer.alloc(70, 1)), false);
		assert.equal(await firmware.addSignature(image(2000), "4.0.0", "early", signature), false);
		release([asset("firmware-early.bin", data), asset("firmware-early.bin.sig", signature)]);
		assert.equal(await releases.check(), 0);
		assert.deepEqual(await signed("early"), signature);
		assert.equal((await h.sql`SELECT 1 FROM firmware_updates WHERE firmware_id = ${old.id}`).length, 0);
	});

	test("an automatic update still waiting leaves its place to a newer image, one of the owner doesn't", async () => {
		const firmware = h.server.ctx.firmware;
		const waiting = async () => (await h.sql<{ firmware_id: number }[]>`SELECT firmware_id FROM firmware_updates WHERE device_id = ${deviceId}`)[0]!.firmware_id;
		await h.sql`UPDATE devices SET firmware = '1.0.0+queue' WHERE id = ${deviceId}`;
		await h.sql`DELETE FROM firmware_updates WHERE device_id = ${deviceId}`;
		const first = (await firmware.upload(image(2000), "1.1.0", "queue")).id;
		await firmware.autoUpdate(deviceId);
		assert.equal(await waiting(), first);
		const second = (await firmware.upload(image(2000), "1.2.0", "queue")).id;
		await firmware.autoUpdate(deviceId);
		assert.equal(await waiting(), second);
		await firmware.request(deviceId, "1.0.0+queue", first, owner.id);
		await firmware.autoUpdate(deviceId);
		assert.equal(await waiting(), first);
		await h.sql`DELETE FROM firmware_updates WHERE device_id = ${deviceId}`;
	});

	test("an automatic update without enough network is tried again, at most 5 times", async () => {
		const firmware = h.server.ctx.firmware;
		await h.sql`UPDATE devices SET firmware = '1.0.0+slow' WHERE id = ${deviceId}`;
		await h.sql`DELETE FROM firmware_updates WHERE device_id = ${deviceId}`;
		const id = (await firmware.upload(image(2000), "1.1.0", "slow")).id;
		const row = async () => (await h.sql<{ status: string | null; timeouts: number }[]>`
			SELECT status, timeouts FROM firmware_updates WHERE device_id = ${deviceId}`)[0]!;
		for (let attempt = 1; attempt <= 5; attempt++) {
			await firmware.autoUpdate(deviceId);
			assert.equal((await row()).status, null, `attempt ${attempt}`);
			await firmware.result(deviceId, FW_STATUS.TIMEOUT);
			assert.deepEqual(await row(), { status: "timeout", timeouts: attempt });
		}
		await firmware.autoUpdate(deviceId);
		assert.equal((await row()).status, "timeout");
		// The owner can always ask for it: counted again from the start
		await firmware.request(deviceId, "1.0.0+slow", id, owner.id);
		assert.deepEqual(await row(), { status: null, timeouts: 0 });
		await h.sql`DELETE FROM firmware_updates WHERE device_id = ${deviceId}`;
	});

	test("national fuel prices: downloaded when old, followed by the vehicles", async () => {
		routes.set("/fuel.csv", {
			type: "text/csv; charset=ISO-8859-1",
			body: Buffer.from('DATA_RILEVAZIONE,BENZINA,GASOLIO_AUTO,GPL\r\n2026-11-09,"1.955,2","2.201,4","833,1"\r\n2026-11-16,"1.969,6","2.210,01","835,66"\r\n', "latin1")
		});
		await h.api("PUT", `/api/devices/${deviceId}/vehicle`, { token: owner.token, body: { fuelUnit: "l_per_100km", fuelType: "diesel", fuelPriceAuto: true } });
		const fuel = h.server.ctx.fuel;
		assert.equal(await fuel.refreshIfStale(), 2);
		const vehicle = (await h.api("GET", `/api/devices/${deviceId}/vehicle`, { token: owner.token })).body;
		assert.deepEqual(vehicle.average, { week: "2026-11-16", price: 2.21 });
		assert.deepEqual(vehicle.rates.price, [{ validFrom: "2026-11-16", value: 2.21, source: "auto" }]);
		// Tried at most every 6 hours
		assert.equal(await fuel.refreshIfStale(), 0);
		// Recent weeks: not downloaded again; errors only logged
		const monday = new Date();
		monday.setUTCDate(monday.getUTCDate() - 1);
		await h.sql`INSERT INTO fuel_averages (fuel, week, price) VALUES ('petrol', ${monday.toISOString().slice(0, 10)}, 1.9)`;
		assert.equal(await fuel.refreshIfStale(Date.now() + 7 * 3600e3), 0);
		await h.sql`DELETE FROM fuel_averages WHERE price = 1.9`;
		routes.set("/fuel.csv", { status: 503, body: "" });
		assert.equal(await fuel.refreshIfStale(Date.now() + 14 * 3600e3), 0);
		routes.set("/fuel.csv", { body: "DATA_RILEVAZIONE,BENZINA\r\n" });
		assert.equal(await fuel.refresh(), 0);
		// The jobs run both checks
		resetDailyJobs();
		await runJobs(h.server.ctx);
	});
});
