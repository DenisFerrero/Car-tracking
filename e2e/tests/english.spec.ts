import { expect, test, type Page } from "@playwright/test";
import { api, open, signedIn, tEn, textKeys, t } from "./support.ts";

// The app in English: the language is taken from the browser at the first login, then it is
// the one of the account (Account → Language), chosen here as a user does. The main screens of
// an owner and of the administration, with data on them, and none of their texts left in
// Italian. The administrator is back to Italian at the end, for the other tests.

test.describe.configure({ mode: "serial" });

let page: Page;
let vehicle = 0;

/** Italian texts of the app that differ in English, without placeholders: none on an English page */
const italianOnly = textKeys.map(key => [t(key), tEn(key)] as const)
	.filter(([italian, english]) => italian !== english && italian.length >= 12 && !italian.includes("{"))
	.map(([italian]) => italian);

/** The Italian texts on a page (semantics: labels and texts) */
async function italianOn (on: Page, route: string): Promise<string[]> {
	await open(on, route);
	await on.waitForTimeout(1000);
	const texts = (await on.locator("flt-semantics").evaluateAll(nodes =>
		nodes.map(node => `${node.getAttribute("aria-label") ?? ""}\n${node.textContent ?? ""}`))).join("\n");
	expect(texts.length, route).toBeGreaterThan(0);
	return italianOnly.filter(text => texts.includes(text));
}

/** Account → Language */
async function language (on: Page, name: "English" | "Italiano"): Promise<void> {
	await open(on, "/account");
	await on.getByRole("button", { name: /(Italiano|English)$/ }).click();
	await on.getByRole("menuitem", { name }).or(on.getByRole("option", { name })).or(on.getByRole("button", { name, exact: true })).last().click();
}

test.beforeAll(async ({ browser }) => {
	page = await signedIn(browser, "amministratore", { locale: "en-GB", timezoneId: "Europe/London" });
	await language(page, "English");
	({ id: vehicle } = await api<{ id: number }>(page, "POST", "/api/vehicles", { name: "Mini en" }));
	await api(page, "POST", `/api/devices/${vehicle}/refuels`, { litres: 30, cost: 54, odometerKm: 20000 });
});
test.afterAll(async () => {
	await language(page, "Italiano");
	await expect(page.getByRole("button", { name: new RegExp(`^${t("navAccount")}`) })).toBeVisible();
	await page.context().close();
});

test("the navigation and the screens in English", async () => {
	for (const key of ["navMap", "navDevices", "navDashboards", "navNotifications", "navAccount"]) {
		// The badge of the unread notifications first; the tab announced in English too
		await expect(page.getByRole("button", { name: new RegExp(`^(\\d+ )?${tEn(key)} Tab \\d of 5$`) })).toBeVisible();
	}
	await open(page, "/devices");
	await expect(page.getByRole("button", { name: /Mini en/ }).first()).toBeVisible();
	await open(page, `/devices/${vehicle}`);
	for (const key of ["tabLive", "tabHistory", "tabAnalysis", "tabAreas", "tabSettings"]) {
		await expect(page.getByRole("tab", { name: tEn(key) })).toBeVisible();
	}
	await open(page, `/devices/${vehicle}/refuels`);
	// Numbers and money in the English way
	await expect(page.getByRole("button", { name: /30 l · €54\.00 €1\.800\/l · 20,000 km$/ })).toBeVisible();
});

test("no Italian left on the pages", async ({ browser }) => {
	// The check sees them: the same kind of page for Bea, in Italian
	const italian = await signedIn(browser, "bea");
	expect((await italianOn(italian, "/devices/add")).length).toBeGreaterThan(3);
	await italian.context().close();
	for (const route of ["/", "/devices", "/devices/add", `/devices/${vehicle}`, `/devices/${vehicle}?tab=1`, `/devices/${vehicle}?tab=2`,
		`/devices/${vehicle}?tab=3`, `/devices/${vehicle}?tab=4`, `/devices/${vehicle}/refuels`, `/devices/${vehicle}/maintenance`,
		`/devices/${vehicle}/costs`, "/dashboards", "/notifications", "/account", "/account/friends", "/account/summary",
		"/account/admin", "/account/admin/logs"]) {
		expect(await italianOn(page, route), route).toEqual([]);
	}
});
