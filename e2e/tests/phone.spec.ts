import { expect, test, type Page } from "@playwright/test";
import { api, open, press, reveal, shown, signedIn, t, textStart, watching } from "./support.ts";

// The phone as a tracker, as the Android app sends its positions (the web app doesn't share
// its own): with the upload token of the phone, not the session. The fixes in the car go to
// the vehicle and the others to the person; getting out of the car (`parked`) proposes the
// parking where the car was last seen, when its owner asked for it.

test.describe.configure({ mode: "serial" });

const VEHICLE = "Furgone e2e";
const PHONE = "Pixel e2e";
let bea: Page;
let vehicle = 0;
let phone = 0;
let token = "";

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

/** A batch of the phone, with its upload token */
async function upload (body: unknown, key = token): Promise<number> {
	const response = await bea.request.post("/api/phones/positions", { data: body, headers: { authorization: `Bearer ${key}` } });
	return response.status();
}

test.beforeAll(async ({ browser }) => {
	bea = await signedIn(browser, "bea");
	({ id: vehicle } = await api<{ id: number }>(bea, "POST", "/api/vehicles", { name: VEHICLE }));
	({ id: phone, uploadToken: token } = await api<{ id: number; uploadToken: string }>(bea, "POST", "/api/phones", { name: PHONE }));
});
test.afterAll(async () => {
	await bea.context().close();
});

test("fixes in the car to the vehicle, the others to the person", async () => {
	// Real time on the page of the vehicle
	const watched = watching(bea, vehicle);
	await open(bea, `/devices/${vehicle}`);
	await watched;
	await expect(shown(bea, t("noPositionReceived"))).toBeVisible();
	const fix = (seconds: number, lat: number, speed: number, vehicleId?: number) =>
		({ time: ago(seconds), lat, lon: 11.34, accuracy: 8, speed, altitude: 54, ...vehicleId === undefined ? {} : { vehicleId } });
	expect(await upload({ positions: [fix(300, 44.49, 63, vehicle), fix(290, 44.491, 63, vehicle), fix(280, 44.492, 63, vehicle)], battery: 80 })).toBe(200);
	await expect(shown(bea, "63 km/h")).toBeVisible();
	await open(bea, `/devices/${vehicle}?tab=1`);
	await expect(shown(bea, textStart("pointsRange", { n: 3 }))).toBeVisible();

	// On foot: the phone
	expect(await upload({ positions: [fix(200, 44.493, 4)] })).toBe(200);
	await open(bea, `/devices/${phone}?tab=1`);
	await expect(shown(bea, textStart("pointsRange", { n: 1 }))).toBeVisible();
	// A token that isn't the one of the phone
	expect(await upload({ positions: [fix(100, 44.49, 4)] }, "x".repeat(43))).toBe(401);
});

test("getting out of the car: the parking proposed where the car was", async () => {
	await open(bea, `/devices/${vehicle}?tab=4`);
	const prompt = bea.getByRole("switch", { name: new RegExp(`^${t("parkingPromptVehicle")}`) });
	await press(await reveal(bea, prompt));
	await expect(prompt).toBeChecked();

	expect(await upload({ positions: [], parked: { vehicleId: vehicle, time: ago(60) } })).toBe(200);
	await open(bea, "/notifications");
	await expect(shown(bea, t("parkingPromptTitle", { device: VEHICLE }))).toBeVisible();
});
