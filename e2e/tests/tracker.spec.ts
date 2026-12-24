import { expect, test, type Page } from "@playwright/test";
import { api, fill, open, outside, press, response, reveal, shown, signedIn, t, tap, textStart, watching } from "./support.ts";
import { EVENT, FEATURE, STATUS, Tracker, point } from "./tracker.ts";

// A tracker from its label to the notifications: the owner adds it with IMEI and pairing
// code, the tracker (the binary protocol of the firmware on /tracker) connects and drives;
// the page follows it in real time, the history has its points. Then the alerts of a drive:
// speed, hours, arrival in an area, parking proposed at ignition off, alarm of the car; the
// driving style of a trip (harsh manoeuvres of the accelerometer) and a crash.

test.describe.configure({ mode: "serial" });

const NAME = "Tracker e2e";
const tracker = new Tracker("356938035643809");
// Milan, then an area 1 km north
const START = { lat: 45.4642, lon: 9.19 };
const AREA = { lat: 45.4732, lon: 9.19 };
let page: Page;
let device = 0;

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

test.beforeAll(async ({ browser }) => {
	page = await signedIn(browser, "amministratore");
});
test.afterAll(async () => {
	tracker.close();
	await page.context().close();
});

test("tracker added with its label, connected, followed in real time", async () => {
	await open(page, "/devices/add");
	await fill(page, t("imeiLabel"), tracker.imei);
	await fill(page, t("pairingCode"), tracker.code);
	await tap(page, t("verify"));
	await fill(page, t("nameLabel"), NAME);
	const claimed = response(page, "/api/devices/claim", "POST");
	await tap(page, t("addToAccount"));
	device = ((await (await claimed).json()) as { id: number }).id;
	// Waiting for the first contact (also announced to the screen reader: its text goes away at once)
	await expect(page.locator("flt-semantics-host").getByText(t("waitingTracker"))).toBeVisible();
	await expect(page.getByRole("button", { name: t("continueLater") })).toBeVisible();

	// First contact: the wizard sees it, with the car alarm input
	expect(await tracker.connect(FEATURE.CAR_ALARM)).toBe(device);
	// On the page (the announcement of the screen reader repeats it)
	await expect(page.locator("flt-semantics-host").getByText(t("trackerConnected"))).toBeVisible();
	const watched = watching(page, device);
	await tap(page, t("openDevice"));
	await watched;
	await expect(shown(page, t("noPositionReceived"))).toBeVisible();

	// The drive began before the pairing: only a tracker already of the owner can tell it
	await outside("installed");
	// A drive: the position comes without reloading the page, with the values of the tracker
	tracker.send(Array.from({ length: 6 }, (_, i) => point(ago(600 - i * 10), START.lat - 0.01 + i * 0.0005, START.lon, { speed: 62 })));
	await expect(shown(page, "62 km/h")).toBeVisible();
	await expect(shown(page, "21,5 °C")).toBeVisible();
	await expect(shown(page, "9 sat")).toBeVisible();
	tracker.send([point(ago(530), START.lat - 0.007, START.lon, { speed: 75, temperature: 22 })]);
	await expect(shown(page, "75 km/h")).toBeVisible();
	await expect(shown(page, "22,0 °C")).toBeVisible();

	// History: the points of the day
	await open(page, `/devices/${device}?tab=1`);
	await expect(shown(page, textStart("pointsRange", { n: 7 }))).toBeVisible();
});

test("alerts of a drive: speed, hours, area, parking proposed, alarm of the car", async () => {
	// Chosen in the settings: speed above 50 km/h, parking at ignition off
	await open(page, `/devices/${device}?tab=4`);
	// The tile: the alert chosen, then its hint
	const speed = page.getByRole("button", { name: t("speedAlertHint") });
	await reveal(page, speed);
	await press(speed);
	const saved = response(page, `/api/devices/${device}/alerts`, "PATCH");
	await page.getByRole("button", { name: t("speedAlertAbove", { n: 50 }) }).click();
	expect((await saved).ok()).toBe(true);
	const prompt = page.getByRole("switch", { name: new RegExp(`^${t("parkingPrompt")}`) });
	await reveal(page, prompt);
	await press(prompt);
	await expect(prompt).toBeChecked();
	// Every day all day (the time pickers are tested by the widget tests); an area at the end
	await api(page, "PATCH", `/api/devices/${device}/alerts`, { usageSchedule: { days: [1, 2, 3, 4, 5, 6, 7], from: "00:00", to: "00:00" } });
	await api(page, "POST", `/api/devices/${device}/geofences`, { name: "Ufficio", ...AREA, radius: 200, polygon: null });

	// From the start to the area at 70-95 km/h, the engine off there
	tracker.send([
		...Array.from({ length: 9 }, (_, i) => point(ago(200 - i * 15), START.lat + i * 0.001, START.lon, { speed: 70 + i * 3 })),
		point(ago(60), AREA.lat, AREA.lon, { speed: 0, status: STATUS.ENGINE_OFF })
	]);
	// The alarm of the car, then its end
	tracker.send([point(ago(40), AREA.lat, AREA.lon, { speed: 0, status: STATUS.ALARM, events: EVENT.CAR_ALARM })]);
	await open(page, `/devices/${device}`);
	await expect(shown(page, textStart("carAlarmBanner"))).toBeVisible();

	await open(page, "/notifications");
	for (const title of [t("kindSpeeding", { device: NAME, n: 70 }), t("kindUsageHours", { device: NAME }), t("kindGeofenceEnter", { device: NAME }),
		t("parkingPromptTitle", { device: NAME }), t("kindCarAlarm")]) {
		await expect(shown(page, title), title).toBeVisible();
	}
	await expect(shown(page, textStart("notificationBodyEnter", { area: "Ufficio" }))).toBeVisible();

	tracker.send([point(ago(20), AREA.lat, AREA.lon, { speed: 0, status: STATUS.ENGINE_OFF, events: EVENT.CAR_ALARM_END })]);
	await expect(shown(page, t("kindCarAlarmEnd"))).toBeVisible();
	await open(page, `/devices/${device}`);
	await expect(shown(page, textStart("carAlarmBanner"))).toHaveCount(0);
});

test("driving style of a trip and a crash", async () => {
	// A trip 50 minutes ago: a harsh braking (60 → 35 km/h), a harsh turn
	const speeds = [40, 60, 35, 37, 50];
	tracker.send([
		...speeds.map((speed, i) => point(ago(3000 - i * 20), START.lat + i * 0.001, START.lon - 0.01,
			{ speed, events: i === 2 || i === 3 ? EVENT.HARSH : 0 })),
		point(ago(2880), START.lat + 0.005, START.lon - 0.01, { speed: 0, status: STATUS.ENGINE_OFF })
	]);
	// Two harsh manoeuvres on a short trip: 2 every 10 km, 60/100
	await open(page, `/devices/${device}?tab=2`);
	const list = page.getByRole("button", { name: textStart("tripsList") }).first();
	await reveal(page, list);
	await press(list);
	// Below the list, maybe out of sight (charts of a second day above it, just after midnight)
	await expect(await reveal(page, shown(page, new RegExp(`${t("tripStyle", { n: 60 })} · ${t("harshDetail", { brakes: "1", accels: "0", turns: "1" })}`)))).toBeVisible();

	// Hit while parked: the owner told at once
	tracker.send([point(ago(5), AREA.lat, AREA.lon, { speed: 0, status: STATUS.ALARM, events: EVENT.CRASH | EVENT.MOTION })]);
	await open(page, "/notifications");
	await expect(shown(page, t("kindCrash", { device: NAME }))).toBeVisible();
});
