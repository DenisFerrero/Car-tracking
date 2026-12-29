import { expect, test, type Page } from "@playwright/test";
import { api, open, outside, press, response, reveal, semantics, shown, signedIn, t, tap } from "./support.ts";
import { COMMAND, FEATURE, STATUS, Tracker, point } from "./tracker.ts";

// A stolen car, from the owner who declares it to the car found: the tracker gets the command and
// answers, the link for the police shows plate and route in a browser without an account and
// follows the car, "car found" ends the link and the command.

test.describe.configure({ mode: "serial" });

const NAME = "Rubata e2e";
const PLATE = "EF456GH";
const tracker = new Tracker("351756051523999");
let owner: Page;
let police: Page;
let device = 0;

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

test.beforeAll(async ({ browser }) => {
	owner = await signedIn(browser, "amministratore");
	({ id: device } = await api<{ id: number }>(owner, "POST", "/api/devices/claim", { imei: tracker.imei, code: tracker.code, name: NAME }));
	await api(owner, "PATCH", `/api/devices/${device}`, { plate: PLATE });
	await outside("installed");
	await tracker.connect(FEATURE.THEFT);
	tracker.send([point(ago(1800), 45.07, 7.68, { speed: 0, status: STATUS.ENGINE_OFF }), point(ago(600), 45.075, 7.685, { speed: 40 }), point(ago(300), 45.08, 7.69, { speed: 50 })]);
});
test.afterAll(async () => {
	tracker.close();
	await police?.context().close();
	await owner.context().close();
});

test("declared from the live map: the tracker follows", async () => {
	await open(owner, `/devices/${device}`);
	await tap(owner, t("theftOpen"));
	await tap(owner, t("theftDeclare"));
	await expect(shown(owner, t("theftDeclareTitle", { name: NAME }))).toBeVisible();
	const declared = response(owner, `/api/devices/${device}/theft`, "POST");
	await owner.getByRole("button", { name: t("theftDeclare"), exact: true }).last().click();
	expect((await declared).ok()).toBe(true);
	await expect(shown(owner, t("theftActiveTitle", { name: NAME }))).toBeVisible();
	// The answer of the tracker reaches the open page
	await expect(shown(owner, t("theftStateActive"))).toBeVisible();
	expect(tracker.commands.filter(command => command.id === COMMAND.THEFT)).toHaveLength(1);
});

test("link for the police: plate, route and position without an account", async ({ browser }) => {
	await press(await reveal(owner, owner.getByRole("button", { name: t("theftLink"), exact: true })));
	const created = response(owner, `/api/devices/${device}/theft/links`, "POST");
	await tap(owner, t("liveLinkNew"));
	const { url } = await (await created).json() as { url: string };
	await tap(owner, t("close"));

	police = await (await browser.newContext()).newPage();
	await police.goto(url.replace(/^https?:\/\/[^/]+/, ""));
	await semantics(police);
	await expect(shown(police, t("theftTitle"))).toBeVisible();
	await expect(shown(police, PLATE)).toBeVisible();
	await expect(shown(police, /50 km\/h/)).toBeVisible();
	tracker.send([point(ago(0), 45.09, 7.7, { speed: 73 })]);
	await expect(shown(police, /73 km\/h/)).toBeVisible({ timeout: 30_000 });
});

test("report to print, without scripts", async () => {
	const theft = await api<{ theft: { id: number } }>(owner, "GET", `/api/devices/${device}/theft`);
	const report = await (await owner.request.get(`/api/devices/${device}/theft/${theft.theft.id}/report?locale=it`)).text();
	expect(report).toContain(PLATE);
	expect(report).toContain(tracker.imei);
	expect(report).not.toMatch(/<script|src=/);
	const page = await owner.context().newPage();
	await page.setContent(report);
	await expect(page.locator("svg polyline")).toBeVisible();
	await page.close();
});

test("car found: the link is over, the tracker goes back to its pace", async () => {
	await press(await reveal(owner, owner.getByRole("button", { name: t("theftFound"), exact: true })));
	await owner.getByRole("button", { name: t("theftFound"), exact: true }).last().click();
	await expect(shown(owner, t("theftPast"))).toBeVisible();
	await expect(shown(police, t("publicLinkGone"))).toBeVisible({ timeout: 30_000 });
	await expect.poll(() => tracker.commands.filter(command => command.id === COMMAND.THEFT).length).toBe(2);
});
