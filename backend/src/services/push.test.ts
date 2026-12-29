import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import { hashToken } from "../auth/secrets.ts";
import { LOCALES, notificationText } from "../i18n.ts";
import type { NotificationData, NotificationKind } from "../i18n.ts";
import { Harness, SKIP, waitFor } from "../test/harness.ts";
import type { User } from "../test/harness.ts";
import { aboutToken, parseFirebaseApp, parseServiceAccount } from "./fcm.ts";
import { runIncidents } from "./incidents.ts";
import { channelOf, sealForPhone, targetRoute } from "./push.ts";
import { WebPush, allowedEndpoint, encrypt } from "./web-push.ts";

// Push notifications: texts in the language of the device, encryption for the phone (AES-GCM)
// and for the browser (RFC 8291), registration, sending through FCM and Web Push (local
// servers), targets gone with the session or refused by the push service.

const KINDS: NotificationKind[] = [
	"motion", "tilt", "power_lost", "low_battery", "car_alarm", "car_alarm_end", "offline", "online", "geofence_enter", "geofence_exit", "phone_battery",
	"long_stop", "battery_health", "maintenance", "firmware", "monthly_summary", "platform_error", "parking_prompt",
	"parking_reminder", "parking_expired", "new_login", "speeding", "usage_hours", "crash", "push_moved",
	"silence", "alarm_contact", "alarm_seen"
];

/** A browser: its keys and the decryption of a Web Push body (RFC 8291) */
function browser () {
	const ecdh = crypto.createECDH("prime256v1");
	const p256dh = ecdh.generateKeys();
	const auth = crypto.randomBytes(16);
	return {
		p256dh, auth,
		decrypt (body: Buffer): string {
			const salt = body.subarray(0, 16);
			const keyLength = body.readUInt8(20);
			const serverPublic = body.subarray(21, 21 + keyLength);
			const record = body.subarray(21 + keyLength);
			const shared = ecdh.computeSecret(serverPublic);
			const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, serverPublic]), 32));
			const key = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
			const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
			const decipher = crypto.createDecipheriv("aes-128-gcm", key, nonce);
			decipher.setAuthTag(record.subarray(record.length - 16));
			const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
			assert.equal(plain.at(-1), 2, "last record");
			return plain.subarray(0, -1).toString("utf8");
		}
	};
}

function openForPhone (sealed: string, key: Buffer): string {
	const data = Buffer.from(sealed, "base64");
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
	decipher.setAuthTag(data.subarray(data.length - 16));
	return Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]).toString("utf8");
}

test("texts of every kind in both languages", () => {
	const data: NotificationData = {
		device: "Panda", area: "Casa", battery: 12, hours: 3, voltage: 12.1, maintenance: "tax", due: "soon", days: 5, km: -1200,
		expected: "2026-12-20", version: "2.4.0", automatic: true, month: "2026-11", distanceKm: 1234, trips: 1, cost: 56.5,
		minutes: 10, by: "Anna", alarm: "power_lost", after: "trip", source: "cells", message: "boom", others: 2, client: "app", agent: "", time: "2026-12-03T10:15:00Z"
	};
	const now = new Date("2026-12-03T20:00:00Z");
	for (const locale of LOCALES) {
		for (const kind of KINDS) {
			const text = notificationText(locale, kind, data, "Europe/Rome", now);
			assert.ok(text.title.length > 0 && text.body.length > 0, `${locale} ${kind}`);
		}
	}
	assert.deepEqual(notificationText("it", "motion", data, "Europe/Rome", now), { title: "Movimento rilevato", body: "Panda, ore 11:15" });
	assert.equal(notificationText(null, "motion", data, "Europe/Rome", now).title, "Motion detected");
	assert.match(notificationText("it", "new_login", data, "UTC", now).body, /^Dispositivo sconosciuto \(app\), ore 10:15/);
	assert.match(notificationText("en", "new_login", { ...data, client: "web", agent: "Firefox, Windows" }, "UTC", now).body, /^Firefox, Windows \(web\)/);
	assert.equal(notificationText("it", "maintenance", { ...data, due: "due", days: 0, km: undefined, expected: undefined }, "UTC", now).title, "Scadenza: Bollo");
	assert.equal(notificationText("en", "monthly_summary", { ...data, cost: null }, "UTC", now).body, "1,234 km · 1 trip");
	assert.equal(notificationText("it", "platform_error", { ...data, others: 0 }, "UTC", now).title, "Errore nuovo nel log");
	assert.deepEqual(notificationText("it", "alarm_contact", data, "Europe/Rome", now),
		{ title: "Anna non risponde a un allarme", body: "Panda, alimentazione scollegata, ore 11:15: controlla tu" });
	assert.equal(notificationText("en", "silence", { ...data, after: "alarm" }, "UTC", now).title, "Tracker silent during an alarm");
	// Another day, in the time zone of the platform: with its date
	const late = new Date("2026-12-04T08:00:00Z");
	assert.equal(notificationText("it", "motion", data, "Europe/Rome", late).body, "Panda, ore 11:15 del 3 dicembre");
	assert.equal(notificationText("en", "motion", data, "Europe/Rome", late).body, "Panda, at 11:15 on 3 December");
	assert.equal(notificationText("it", "motion", { ...data, time: "2026-12-03T23:30:00Z" }, "Europe/Rome", late).body, "Panda, ore 00:30");
});

test("channels and pages of the notifications", () => {
	assert.deepEqual(["tilt", "offline", "firmware"].map(kind => channelOf(kind as NotificationKind)), ["alarm", "alert", "info"]);
	const data = { device: "Panda", month: "2026-11", time: "" };
	assert.equal(targetRoute("platform_error", null, data, false), "/account/admin/logs");
	assert.equal(targetRoute("new_login", null, data, false), "/account");
	assert.equal(targetRoute("monthly_summary", null, data, false), "/account/summary?month=2026-11");
	assert.equal(targetRoute("motion", 4, data, true), "/devices/4?tab=1");
	assert.equal(targetRoute("motion", 4, data, false), "/devices/4?tab=0");
	assert.deepEqual(["silence", "alarm_contact", "alarm_seen"].map(kind => channelOf(kind as NotificationKind)), ["alarm", "alarm", "alert"]);
	assert.equal(targetRoute("silence", 4, data, true), "/devices/4?tab=0");
	assert.equal(targetRoute("parking_reminder", 4, data, true), "/devices/4?tab=0");
});

test("encryption for the phone and for the browser, VAPID", () => {
	const key = crypto.randomBytes(32);
	assert.equal(openForPhone(sealForPhone("ciao", key), key), "ciao");

	const b = browser();
	const body = encrypt(Buffer.from("{\"title\":\"x\"}"), b);
	assert.equal(b.decrypt(body), "{\"title\":\"x\"}");
	assert.equal(body.readUInt32BE(16), 4096);

	const web = new WebPush("m".repeat(32), "https://cars.example.com");
	assert.equal(web.publicKey, new WebPush("m".repeat(32), "https://other.example.com").publicKey, "derived from the master key");
	assert.notEqual(web.publicKey, new WebPush("n".repeat(32), "https://cars.example.com").publicKey);
	assert.equal(Buffer.from(web.publicKey, "base64url").length, 65);

	assert.ok(allowedEndpoint("https://fcm.googleapis.com/fcm/send/abc", ["fcm.googleapis.com"], false));
	assert.ok(allowedEndpoint("https://db5.notify.windows.com/w/?token=x", ["notify.windows.com"], false));
	assert.ok(!allowedEndpoint("https://evilnotify.windows.com/x", ["notify.windows.com"], false));
	assert.ok(!allowedEndpoint("http://fcm.googleapis.com/x", ["fcm.googleapis.com"], false));
	assert.ok(allowedEndpoint("http://127.0.0.1:9/x", ["127.0.0.1"], true));
	assert.ok(!allowedEndpoint("not a url", ["fcm.googleapis.com"], true));
	assert.ok(!allowedEndpoint("ftp://fcm.googleapis.com/x", ["fcm.googleapis.com"], true));
});

test("files of Firebase", () => {
	const services = (packageName: string) => JSON.stringify({
		project_info: { project_number: "123456", project_id: "cars-1" },
		client: [{ client_info: { mobilesdk_app_id: "1:123456:android:abc", android_client_info: { package_name: packageName } }, api_key: [{ current_key: "AIza-key" }] }]
	});
	assert.deepEqual(parseFirebaseApp(services("io.github.denisferrero.cartracking"), "io.github.denisferrero.cartracking"),
		{ apiKey: "AIza-key", appId: "1:123456:android:abc", senderId: "123456", projectId: "cars-1" });
	assert.throws(() => parseFirebaseApp(services("com.other"), "io.github.denisferrero.cartracking"), /no Android app io.github.denisferrero.cartracking/);
	assert.throws(() => parseServiceAccount("{\"project_id\":\"x\"}"), /not the key of a Firebase service account/);
});

interface Recorded {
	/** Of the answer */
	status: number;
	url: string;
	body: Buffer;
	headers: http.IncomingHttpHeaders;
}

describe("push notifications", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let google: http.Server;
	let base: string;
	const requests: Recorded[] = [];
	// FCM: tokens refused by the push service
	const unregistered = new Set<string>();
	/** Answer 400 of FCM to every message, null = accepted */
	let badRequest: object | null = null;
	/** Next messages FCM answers 503 to; delay of the browsers */
	let failures = 0;
	let slowWeb = 0;
	let webStatus = 201;

	const services = JSON.stringify({
		project_info: { project_number: "123456", project_id: "cars-1" },
		client: [{ client_info: { mobilesdk_app_id: "1:123456:android:abc", android_client_info: { package_name: "io.github.denisferrero.cartracking" } }, api_key: [{ current_key: "AIza-key" }] }]
	});
	const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const account = JSON.stringify({
		project_id: "cars-1", client_email: "push@cars-1.iam.gserviceaccount.com",
		private_key: privateKey.export({ type: "pkcs8", format: "pem" })
	});

	before(async () => {
		google = http.createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", chunk => chunks.push(chunk));
			request.on("end", () => {
				const recorded = { url: request.url ?? "", body: Buffer.concat(chunks), headers: request.headers, status: 0 };
				requests.push(recorded);
				let status = 200;
				let body: unknown = {};
				if (recorded.url === "/token") body = { access_token: "oauth-token", expires_in: 3600 };
				else if (recorded.url.startsWith("/v1/")) {
					const token = (JSON.parse(recorded.body.toString()) as { message: { token: string } }).message.token;
					status = unregistered.has(token) ? 404 : badRequest === null ? 200 : 400;
					if (status === 400) body = badRequest;
					if (failures > 0) {
						failures--;
						status = 503;
					}
				} else status = webStatus;
				recorded.status = status;
				setTimeout(() => {
					response.writeHead(status, { "content-type": "application/json" });
					response.end(JSON.stringify(body));
				}, recorded.url === "/push/slow" ? slowWeb : 0);
			});
		});
		await new Promise<void>(resolve => google.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(google.address() as { port: number }).port}`;
		h = await Harness.start({ FCM_SERVICE_ACCOUNT: account, FCM_APP: services, FCM_TOKEN_URL: `${base}/token`, FCM_API_URL: base });
		anna = await h.onboard("anna@example.com", "Anna");
	});
	after(async () => {
		await h?.close();
		await new Promise(resolve => google?.close(resolve));
	});

	test("a 400 of FCM: only a wrong token removes the registration of the phone", async () => {
		const carla = await h.onboard("carla-400@example.com", "Carla");
		const target = { kind: "fcm", token: "fcm-token-of-carla-0123456789abc", key: crypto.randomBytes(32).toString("base64"), locale: "it" };
		assert.equal((await h.api("PUT", "/api/account/push", { token: carla.token, body: target })).status, 200);
		const registered = async () => (await h.sql`SELECT 1 FROM push_targets WHERE user_id = ${carla.id}`).length;
		const send = async () => {
			await h.server.ctx.notifier.notifyLogin(carla.id, "app", "");
			await h.server.ctx.push.resume();
		};
		try {
			badRequest = { error: { code: 400, message: "Android message is too big", status: "INVALID_ARGUMENT" } };
			await send();
			assert.equal(await registered(), 1);
			badRequest = { error: { code: 400, message: "The registration token is not a valid FCM registration token", status: "INVALID_ARGUMENT" } };
			await send();
			assert.equal(await registered(), 0);
		} finally {
			badRequest = null;
			requests.length = 0;
		}
		assert.equal(aboutToken({ error: { details: [{ fieldViolations: [{ field: "message.token" }] }] } }), true);
		assert.equal(aboutToken({ error: { details: [null, { fieldViolations: [null, { field: "message.data" }] }] } }), false);
		assert.equal(aboutToken(null), false);
	});

	test("registration, sending to the phone and the browser, targets removed", async () => {
		const config = (await h.api("GET", "/api/config")).body;
		assert.deepEqual(config.push.android, { apiKey: "AIza-key", appId: "1:123456:android:abc", senderId: "123456", projectId: "cars-1" });
		assert.equal(config.push.webKey, new WebPush(h.server.ctx.config.CRYPTO_MASTER_KEY, "").publicKey);

		// The phone (Italian) and a browser (English) of Anna, each with its session
		const key = crypto.randomBytes(32);
		const phone = { kind: "fcm", token: "fcm-token-of-the-phone-0123456789", key: key.toString("base64"), locale: "it" };
		assert.equal((await h.api("PUT", "/api/account/push", { token: anna.token, body: phone })).status, 200);
		assert.equal((await h.api("GET", "/api/account", { token: anna.token })).body.push, true);
		const browserToken = await h.session(anna.id);
		const b = browser();
		const subscription = {
			kind: "web", endpoint: `${base}/push/anna`, p256dh: b.p256dh.toString("base64url"), auth: b.auth.toString("base64url"), locale: "en"
		};
		for (const endpoint of ["https://evil.example.com/push", "http://169.254.169.254/latest"]) {
			const refused = await h.api("PUT", "/api/account/push", { token: browserToken, body: { ...subscription, endpoint } });
			assert.equal(refused.body.error, "push_endpoint");
		}
		const notPoint = { ...subscription, p256dh: Buffer.alloc(65, 3).toString("base64url") };
		assert.equal((await h.api("PUT", "/api/account/push", { token: browserToken, body: notPoint })).body.error, "push_endpoint");
		assert.equal((await h.api("PUT", "/api/account/push", { token: browserToken, body: { ...phone, key: "short" } })).status, 400);
		assert.equal((await h.api("PUT", "/api/account/push", { token: browserToken, body: subscription })).status, 200);

		// A new login of Anna: on both, in their languages, encrypted
		await h.server.ctx.notifier.notifyLogin(anna.id, "web", "Firefox, Windows");
		await waitFor(() => requests.some(r => r.url.startsWith("/v1/")) && requests.some(r => r.url === "/push/anna"));
		const sent = requests.find(r => r.url === "/v1/projects/cars-1/messages:send")!;
		assert.equal(sent.headers.authorization, "Bearer oauth-token");
		const message = (JSON.parse(sent.body.toString()) as { message: { token: string; data: { c: string }; android: { priority: string } } }).message;
		assert.equal(message.token, phone.token);
		assert.equal(message.android.priority, "high");
		assert.ok(!sent.body.toString().includes("Firefox"), "only ciphertext through Google");
		const forPhone = JSON.parse(openForPhone(message.data.c, key));
		assert.deepEqual([forPhone.kind, forPhone.channel, forPhone.title, forPhone.route], ["new_login", "alert", "Nuovo accesso", "/account"]);
		assert.match(forPhone.body, /^Firefox, Windows \(web\), ore /);

		const pushed = requests.find(r => r.url === "/push/anna")!;
		assert.equal(pushed.headers["content-encoding"], "aes128gcm");
		assert.equal(pushed.headers.urgency, "high");
		assert.match(String(pushed.headers.authorization), new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${config.push.webKey}$`));
		// The JWT signed with the key announced to the browsers
		const jwt = String(pushed.headers.authorization).slice(8, String(pushed.headers.authorization).indexOf(","));
		const [header, claims, signature] = jwt.split(".");
		const publicKey = crypto.createPublicKey({
			key: { kty: "EC", crv: "P-256", x: Buffer.from(config.push.webKey, "base64url").subarray(1, 33).toString("base64url"),
				y: Buffer.from(config.push.webKey, "base64url").subarray(33).toString("base64url") },
			format: "jwk"
		});
		assert.ok(crypto.verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url")));
		assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).aud, base);
		const forBrowser = JSON.parse(b.decrypt(pushed.body));
		assert.deepEqual([forBrowser.title, forBrowser.route], ["New login", "/account"]);

		// Refused by the push services (app uninstalled, subscription cancelled): removed;
		// a temporary error keeps the target
		unregistered.add(phone.token);
		webStatus = 500;
		await h.server.ctx.notifier.notifySummary(anna.id, "2026-11", { distanceKm: 10, trips: 1, cost: null } as never);
		await waitFor(async () => (await h.sql`SELECT kind FROM push_targets`).length === 1);
		const info = requests.filter(r => r.url === "/push/anna").at(-1)!;
		assert.equal(info.headers.urgency, "normal");
		webStatus = 410;
		await h.server.ctx.notifier.notifySummary(anna.id, "2026-11", { distanceKm: 10, trips: 1, cost: null } as never);
		await waitFor(async () => (await h.sql`SELECT kind FROM push_targets`).length === 0);

		// Gone with the session (logout) or by request
		webStatus = 201;
		await h.api("PUT", "/api/account/push", { token: browserToken, body: subscription });
		await h.api("POST", "/api/auth/logout", { token: browserToken });
		assert.equal((await h.sql`SELECT 1 FROM push_targets`).length, 0);
		await h.api("PUT", "/api/account/push", { token: anna.token, body: phone });
		assert.equal((await h.api("DELETE", "/api/account/push", { token: anna.token })).status, 200);
		assert.equal((await h.api("GET", "/api/account", { token: anna.token })).body.push, false);
	});

	test("nothing to the devices of a session no longer valid", async () => {
		const b = browser();
		const token = await h.session(anna.id);
		const subscription = {
			kind: "web", endpoint: `${base}/push/ended`, p256dh: b.p256dh.toString("base64url"), auth: b.auth.toString("base64url"), locale: "it"
		};
		assert.equal((await h.api("PUT", "/api/account/push", { token, body: subscription })).status, 200);
		const sent = () => requests.filter(r => r.url === "/push/ended").length;
		const send = async () => {
			await h.server.ctx.notifier.notifySummary(anna.id, "2026-11", { distanceKm: 1, trips: 1, cost: null } as never);
			await h.server.ctx.push.resume();
		};
		await send();
		assert.equal(sent(), 1);

		// Expired session: the target stays until the cleanup, silent
		await h.sql`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${hashToken(token)}`;
		await send();
		assert.equal(sent(), 1);
		await h.sql`UPDATE sessions SET expires_at = now() + interval '1 hour' WHERE token_hash = ${hashToken(token)}`;
		// No login at the provider for OIDC_REAUTH_DAYS (out of the group), or blocked
		await h.sql`UPDATE users SET identity_checked_at = now() - interval '31 days' WHERE id = ${anna.id}`;
		await send();
		assert.equal(sent(), 1);
		await h.sql`UPDATE users SET identity_checked_at = now(), disabled = true WHERE id = ${anna.id}`;
		await send();
		assert.equal(sent(), 1);
		await h.sql`UPDATE users SET disabled = false WHERE id = ${anna.id}`;
		await send();
		assert.equal(sent(), 2);
		await h.api("POST", "/api/auth/logout", { token });
	});

	test("car alarm: its own channel, a call for the owner, the device to stop the siren at the end", async () => {
		const bruno = await h.onboard("bruno@example.com", "Bruno");
		await h.befriend(anna, bruno);
		const car = await h.claim(anna, "860000000000601", "Panda");
		await h.api("POST", `/api/devices/${car}/shares`, { token: anna.token, body: { userId: bruno.id, expiresAt: null } });
		const keys = { anna: crypto.randomBytes(32), bruno: crypto.randomBytes(32) };
		for (const [user, key, token] of [[anna, keys.anna, "fcm-token-of-anna-0123456789abcdef"], [bruno, keys.bruno, "fcm-token-of-bruno-0123456789abcdef"]] as const) {
			await h.api("PUT", "/api/account/push", { token: user.token, body: { kind: "fcm", token, key: key.toString("base64"), locale: "it" } });
		}
		const received = (token: string, key: Buffer) => requests.filter(r => r.url.startsWith("/v1/") && r.body.toString().includes(token))
			.map(r => (JSON.parse(r.body.toString()) as { message: { data: { c: string }; android: { priority: string } } }).message)
			.map(message => ({ priority: message.android.priority, ...JSON.parse(openForPhone(message.data.c, key)) }));
		const position = { lat: 45, lon: 9 };

		await h.server.ctx.notifier.notifyCarAlarm(car, "car_alarm", new Date(), position);
		await waitFor(() => received("anna", keys.anna).length === 1 && received("bruno", keys.bruno).length === 1);
		const [owner] = received("anna", keys.anna);
		assert.deepEqual([owner.kind, owner.channel, owner.call, owner.deviceId, owner.route, owner.priority],
			["car_alarm", "car_alarm", true, car, `/devices/${car}?tab=0`, "high"]);
		assert.equal(owner.title, "Antifurto dell'auto in allarme");
		const [viewer] = received("bruno", keys.bruno);
		assert.deepEqual([viewer.channel, viewer.call, viewer.deviceId], ["car_alarm", false, car]);

		// The end: a quiet notification, delivered right away to stop the siren
		await h.server.ctx.notifier.notifyCarAlarm(car, "car_alarm_end", new Date(), position);
		await waitFor(() => received("anna", keys.anna).length === 2);
		const end = received("anna", keys.anna)[1]!;
		assert.deepEqual([end.kind, end.channel, end.call, end.deviceId, end.priority], ["car_alarm_end", "info", false, car, "high"]);
		// The other notifications carry no device for the siren
		await h.server.ctx.notifier.notifyDevice(car, "offline", new Date());
		await waitFor(() => received("anna", keys.anna).length === 3);
		assert.equal(received("anna", keys.anna)[2]!.deviceId, undefined);
		await h.api("DELETE", "/api/account/push", { token: anna.token });
		await h.api("DELETE", "/api/account/push", { token: bruno.token });
	});

	/** Messages FCM took of a phone, decrypted */
	const taken = (token: string, key: Buffer) => requests.filter(r => r.url.startsWith("/v1/") && r.status === 200 && r.body.toString().includes(token))
		.map(r => JSON.parse(openForPhone((JSON.parse(r.body.toString()) as { message: { data: { c: string } } }).message.data.c, key)));
	const withPhone = async (name: string) => {
		const user = await h.onboard(`${name}@example.com`, name);
		const key = crypto.randomBytes(32), token = `fcm-token-of-${name}-0123456789abcdefgh`;
		const register = (address = token, session = user.token) => h.api("PUT", "/api/account/push", {
			token: session, body: { kind: "fcm", token: address, key: key.toString("base64"), locale: "it" }
		});
		assert.equal((await register()).status, 200);
		return { user, key, token, register, taken: () => taken(token, key) };
	};
	const queued = async (userId: number) => (await h.sql`
		SELECT 1 FROM push_queue q JOIN push_targets t ON t.id = q.target_id WHERE t.user_id = ${userId}`).length;

	test("an alarm without an answer: told again with the same notification, off every phone once seen", async () => {
		const { user, key, token } = await withPhone("elena");
		const car = await h.claim(user, "860000000000641", "Panda");
		await h.server.ctx.notifier.notifyDevice(car, "power_lost", new Date());
		await waitFor(() => taken(token, key).length === 1);
		const [first] = taken(token, key);
		assert.deepEqual([first.channel, first.deviceId, typeof first.incident], ["alarm", car, "number"]);
		await h.sql`UPDATE alarm_incidents SET opened_at = now() - interval '4 minutes' WHERE id = ${first.incident}`;
		await runIncidents(h.server.ctx);
		await runIncidents(h.server.ctx);
		await waitFor(() => taken(token, key).length === 2);
		assert.deepEqual(taken(token, key)[1], first);

		assert.equal((await h.api("POST", `/api/alarms/${first.incident}/seen`, { token: user.token })).status, 200);
		await waitFor(() => taken(token, key).length === 3);
		assert.deepEqual(taken(token, key)[2], { id: 0, kind: "alarm_dismiss", deviceId: car, incident: first.incident, ids: [first.id] });

		// A phone Google doesn't know any more: its registration goes; a server that stops is silent
		await h.server.ctx.notifier.notifyDevice(car, "silence", new Date(), undefined, { after: "trip" });
		await waitFor(() => taken(token, key).length === 4);
		unregistered.add(token);
		await h.server.ctx.push.dismiss(taken(token, key)[3]!.incident, car);
		assert.equal((await h.sql`SELECT 1 FROM push_targets WHERE user_id = ${user.id}`).length, 0);
	});

	test("a failure of FCM: the car alarm is sent again; its end cancels a start still waiting", async () => {
		const { user, taken: messages } = await withPhone("dora");
		const car = await h.claim(user, "860000000000621", "Uno");
		const { notifier } = h.server.ctx;
		failures = 1;
		await notifier.notifyCarAlarm(car, "car_alarm", new Date(), { lat: null, lon: null });
		await waitFor(() => failures === 0);
		assert.equal(messages().length, 0);
		await waitFor(() => messages().length === 1);
		assert.deepEqual([messages()[0].kind, messages()[0].call], ["car_alarm", true]);
		await waitFor(async () => await queued(user.id) === 0);

		failures = 1;
		await notifier.notifyCarAlarm(car, "car_alarm", new Date(), { lat: null, lon: null });
		await waitFor(() => failures === 0);
		await h.server.ctx.push.resume();
		await notifier.notifyCarAlarm(car, "car_alarm_end", new Date(), { lat: null, lon: null });
		await waitFor(() => messages().length === 2);
		assert.equal(messages()[1].kind, "car_alarm_end");
		await waitFor(async () => await queued(user.id) === 0);
	});

	test("messages left by a stop of the server are sent at the next start; too old or of a share ended: not", async () => {
		const { user, taken: messages, token } = await withPhone("elio");
		const car = await h.claim(user, "860000000000622", "Uno");
		const add = async (deviceId: number | null, age: string) => {
			const [row] = await h.sql<{ id: number }[]>`
				INSERT INTO notifications (user_id, device_id, kind, data, created_at)
				VALUES (${user.id}, ${deviceId}, 'crash', ${h.sql.json({ device: "Uno", time: new Date().toISOString() })}, now() - ${age}::interval) RETURNING id`;
			await h.sql`INSERT INTO push_queue (notification_id, target_id) SELECT ${row!.id}, id FROM push_targets WHERE address = ${token}`;
		};
		const other = await h.onboard("other-622@example.com", "Other");
		await add(car, "1 minute");
		await add(car, "25 hours");
		await add(await h.claim(other, "860000000000623", "Altra"), "1 minute");
		await h.server.ctx.push.resume();
		assert.deepEqual(messages().map(message => message.kind), ["crash"]);
		assert.equal(await queued(user.id), 0);
	});

	test("a browser that doesn't answer holds up no phone; start and end in their order", async () => {
		const { user, taken: messages } = await withPhone("fabio");
		const car = await h.claim(user, "860000000000624", "Uno");
		const b = browser();
		const session = await h.session(user.id);
		assert.equal((await h.api("PUT", "/api/account/push", { token: session, body: {
			kind: "web", endpoint: `${base}/push/slow`, p256dh: b.p256dh.toString("base64url"), auth: b.auth.toString("base64url"), locale: "it"
		} })).status, 200);
		slowWeb = 2500;
		try {
			const start = Date.now();
			await h.server.ctx.notifier.notifyCarAlarm(car, "car_alarm", new Date(), { lat: null, lon: null });
			await h.server.ctx.notifier.notifyCarAlarm(car, "car_alarm_end", new Date(), { lat: null, lon: null });
			await waitFor(() => messages().length === 2);
			assert.ok(Date.now() - start < 1500, `${Date.now() - start} ms`);
			assert.deepEqual(messages().map(message => message.kind), ["car_alarm", "car_alarm_end"]);
			await h.server.ctx.push.resume();
		} finally {
			slowWeb = 0;
		}
		await h.api("POST", "/api/auth/logout", { token: session });
	});

	test("an old car alarm, or one already over, is told with its date and doesn't ring", async () => {
		const { user, taken: messages } = await withPhone("gino");
		const car = await h.claim(user, "860000000000625", "Uno");
		const { notifier, push } = h.server.ctx;
		const old = new Date(Date.now() - 30 * 3600e3);
		await notifier.notifyCarAlarm(car, "car_alarm", old, { lat: null, lon: null });
		await push.resume();
		assert.deepEqual([messages()[0].channel, messages()[0].call, messages()[0].at], ["alarm", false, old.toISOString()]);
		assert.match(messages()[0].body, / del \d+ [a-z]+$/);
		// Both arrived after the end: one minute ago, over ten seconds later
		const start = new Date(Date.now() - 60e3);
		await h.sql`
			INSERT INTO notifications (user_id, device_id, kind, data)
			VALUES (${user.id}, ${car}, 'car_alarm_end', ${h.sql.json({ device: "Uno", time: new Date(start.getTime() + 10e3).toISOString() })})`;
		await notifier.notifyCarAlarm(car, "car_alarm", start, { lat: null, lon: null });
		await push.resume();
		assert.deepEqual([messages()[1].channel, messages()[1].call], ["alarm", false]);
	});

	test("with an old login the notifications can't be turned off; a new address is taken, and the old one told", async () => {
		const { user, taken: messages, key } = await withPhone("ines");
		const old = await h.session(user.id, "app", 16 * 60e3);
		const body = (token: string) => ({ kind: "fcm", token, key: key.toString("base64"), locale: "it" });
		// Never registered: nothing to turn off
		assert.equal((await h.api("DELETE", "/api/account/push", { token: old })).status, 200);
		const [first, second] = ["fcm-token-of-ines-old-0123456789abcdef", "fcm-token-of-ines-new-0123456789abcdef"];
		assert.equal((await h.api("PUT", "/api/account/push", { token: old, body: body(first) })).status, 200);
		const refused = await h.api("DELETE", "/api/account/push", { token: old });
		assert.deepEqual([refused.status, refused.body.error], [401, "step_up_required"]);
		assert.equal((await h.api("PUT", "/api/account/push", { token: old, body: body(first) })).status, 200);
		assert.equal(taken(first, key).length, 0);
		assert.equal((await h.api("PUT", "/api/account/push", { token: old, body: body(second) })).status, 200);
		await waitFor(() => taken(first, key).length === 1);
		assert.deepEqual([taken(first, key)[0].kind, taken(first, key)[0].route], ["push_moved", "/account"]);
		assert.equal(messages().length, 0);
		// After a recent login: the user is there
		assert.equal((await h.api("PUT", "/api/account/push", { token: user.token, body: body("fcm-token-of-ines-now-0123456789abcdef") })).status, 200);
		assert.equal(messages().length, 0);
		assert.equal((await h.api("DELETE", "/api/account/push", { token: user.token })).status, 200);
	});

	test("without Firebase: only the browsers", async () => {
		const other = await Harness.start({}, false);
		try {
			assert.equal((await other.api("GET", "/api/config")).body.push.android, null);
			const token = await other.session(anna.id);
			const refused = await other.api("PUT", "/api/account/push", {
				token, body: { kind: "fcm", token: "fcm-token-of-the-phone-0123456789", key: crypto.randomBytes(32).toString("base64"), locale: "it" }
			});
			assert.equal(refused.body.error, "push_unavailable");
		} finally {
			await other.close();
		}
	});
});
