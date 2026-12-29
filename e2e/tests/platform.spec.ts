import { expect, test, type Page } from "@playwright/test";
import { clickCanvas, fill, login, open, press, reveal, semantics, t, tap } from "./support.ts";

// The platform from the browser, as a user goes through it: the login of the administrator
// at the provider (fake OpenID Connect, in place of Authelia) and a reload of the page, a
// vehicle, its refuels and the real consumption, a polygon area, the summary of the month, a
// temporary link to the position opened without an account, logout, a user outside the group
// refused and a user of the group. The steps follow each other on the same account.

test.describe.configure({ mode: "serial" });

let page: Page;
let vehicle = 0;

/** A tab of the navigation: its name starts with the label ("Devices, Tab 2 of 5"), while other buttons may
 * only contain it ("Export my data, profile, logins, friends, devices…"). */
const nav = (key: string) => page.getByRole("button", { name: new RegExp(`^${t(key)}`) });

test.beforeAll(async ({ browser }) => {
	page = await browser.newPage();
});
test.afterAll(async () => {
	await page.close();
});

test("login at the provider, the page reloaded keeps the session", async () => {
	await open(page, "/");
	await login(page, "amministratore");
	await expect(nav("navMap")).toBeVisible();
	// The one-time code is gone from the address: a reload doesn't send it again
	expect(new URL(page.url()).search).toBe("");
	await page.reload();
	await semantics(page);
	await expect(nav("navMap")).toBeVisible();
	await expect(page.getByText(t("loginErrExpired"))).toHaveCount(0);
	// Administrator from the group of the provider
	await nav("navAccount").click();
	await expect(page.getByRole("button", { name: new RegExp(t("administration")) })).toBeVisible();
});

test("vehicle without a tracker, from the devices", async () => {
	await nav("navDevices").click();
	await page.getByRole("button", { name: t("add") }).click();
	await page.getByRole("button", { name: new RegExp(t("vehicleOption")) }).click();
	await fill(page, t("vehicleName"), "Panda e2e");
	const created = page.waitForResponse(response => response.url().endsWith("/api/vehicles") && response.request().method() === "POST");
	await tap(page, t("addVehicle"));
	vehicle = ((await (await created).json()) as { id: number }).id;
	expect(vehicle).toBeGreaterThan(0);
	await expect(page.getByText("Panda e2e").first()).toBeVisible();
});

test("refuels: two full tanks give the real consumption", async () => {
	await open(page, `/devices/${vehicle}/refuels`);
	await expect(page.getByText(t("noRefuels"))).toBeVisible();
	for (const [litres, cost, odometer] of [["30", "57", "10000"], ["40", "76", "10500"]] as const) {
		await page.getByRole("button", { name: t("addRefuel") }).click();
		await fill(page, t("refuelLitres"), litres);
		await fill(page, t("refuelCost"), cost);
		await fill(page, t("refuelOdometer"), odometer);
		await tap(page, t("save"));
		await expect(page.getByText(t("refuelSaved")).first()).toBeVisible();
	}
	// 40 litres over 500 km, at 1.90 €/l
	await expect(page.getByText(t("realConsumption", { value: "8,0 l/100 km" }))).toBeVisible();
	await expect(page.getByRole("button", { name: /40 l · 76,00 € 1,900 €\/l · 10\.500 km/ })).toBeVisible();
});

test("polygon area drawn on the map", async () => {
	await open(page, `/devices/${vehicle}?tab=3`);
	await page.getByRole("button", { name: t("addArea") }).click();
	await press(page.getByRole("button", { name: t("areaPolygon") }));
	await expect(page.getByText(t("tapMapToDraw"))).toBeVisible();
	// Four corners on the map, around its center
	const map = (await page.locator(`[aria-label="${t("navMap")}"]`).boundingBox())!;
	const center = { x: map.x + map.width / 2, y: map.y + map.height / 2 };
	await clickCanvas(page, [[-80, -50], [80, -50], [60, 60], [-60, 60]].map(([dx, dy]) => ({ x: center.x + dx!, y: center.y + dy! })));
	await expect(page.getByText(t("areaVertices", { n: 4 }))).toBeVisible();
	await fill(page, t("areaName"), "Quartiere");
	const saved = page.waitForResponse(response => response.url().endsWith(`/api/devices/${vehicle}/geofences`) && response.request().method() === "POST");
	await page.getByRole("button", { name: t("save") }).click();
	const response = await saved;
	expect(response.status(), `${await response.text()} ${response.request().postData()}`).toBe(200);
	expect((response.request().postDataJSON() as { polygon: [number, number][] }).polygon).toHaveLength(4);
	await expect(page.getByRole("button", { name: new RegExp(`^Quartiere ${t("areaPolygonSummary", { n: 4, state: "" }).split(" · ")[0]}`) })).toBeVisible();
});

test("summary of the month from the account", async () => {
	await nav("navAccount").click();
	await page.getByRole("button", { name: new RegExp(t("monthlySummary")) }).first().click();
	await expect(page.getByRole("button", { name: t("previousMonth") })).toBeVisible();
	// The month just ended has no refuels; the current one the two of the vehicle
	await page.getByRole("button", { name: t("nextMonth") }).click();
	await expect(page.getByText(t("summaryPartial"))).toBeVisible();
	await expect(page.getByRole("button", { name: /Panda e2e/ })).toContainText(t("summaryRefuels", { n: 2, value: "133,00 €" }));
});

test("temporary link: created in the settings, opened without an account, revoked", async ({ browser }) => {
	await open(page, `/devices/${vehicle}?tab=4`);
	const create = page.getByRole("button", { name: t("liveLinkNew") });
	// Further down than the alerts and the parking: the list builds it once scrolled there
	await reveal(page, create);
	await create.click();
	const created = page.waitForResponse(response => response.url().endsWith(`/api/devices/${vehicle}/links`) && response.request().method() === "POST");
	await tap(page, t("liveLinkNew"));
	const { url } = (await (await created).json()) as { url: string };
	await expect(page.getByText(t("liveLinkCreated"))).toBeVisible();
	await tap(page, t("close"));

	// Another browser, no session: name of the vehicle, no position yet
	const visitor = await browser.newPage();
	await visitor.goto(url);
	await semantics(visitor);
	await expect(visitor.getByText("Panda e2e")).toBeVisible();
	await expect(visitor.getByText(t("publicLinkNoPosition"))).toBeVisible();

	await page.getByRole("button", { name: t("liveLinkRevoke") }).click();
	await expect(page.getByText(t("liveLinkRevoked")).first()).toBeVisible();
	await visitor.reload();
	await semantics(visitor);
	await expect(visitor.getByText(t("publicLinkGone"))).toBeVisible();
	await visitor.close();
});

test("logout, a user outside the group refused, a user of the group back on the page asked", async () => {
	await open(page, "/account");
	// Below the open sessions, one for each login of the tests before
	await press((await reveal(page, page.getByRole("button", { name: new RegExp(t("logout")) }))).last());
	await expect(page.getByRole("button", { name: t("login"), exact: true })).toBeVisible();

	await login(page, "ospite");
	await expect(page.getByText(t("loginErrUnauthorized"))).toBeVisible();
	expect(new URL(page.url()).search).toBe("");

	await open(page, "/notifications");
	await login(page, "bea");
	await expect(page.getByText(t("notificationsTitle")).first()).toBeVisible();
	expect(new URL(page.url()).hash).toBe("#/notifications");
	await nav("navAccount").click();
	await expect(page.getByRole("button", { name: new RegExp(t("administration")) })).toHaveCount(0);
});
