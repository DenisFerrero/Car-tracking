import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { api, open, response, semantics, shown, signedIn, t, textStart, watching } from "./support.ts";
import { Tracker, point } from "./tracker.ts";

// Restarts with a page open and a tracker connected (run last: project "restart" of
// playwright.config.ts). The database restarted: the backend goes on with new connections.
// The backend restarted (its migrations already applied): the session is still valid, the
// page and the tracker connect again by themselves, the data written before are there.
// run.sh restarts the containers: a file <db|app>.restart in e2e/control, <db|app>.done back.

test.describe.configure({ mode: "serial" });

const control = new URL("../control/", import.meta.url);
const tracker = new Tracker("352099001761481");
let page: Page;
let device = 0;

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

/** A container restarted by run.sh, ready again */
async function restart (name: "db" | "app"): Promise<void> {
	const done = new URL(`${name}.done`, control);
	fs.rmSync(done, { force: true });
	fs.writeFileSync(new URL(`${name}.restart`, control), "");
	await expect.poll(() => fs.existsSync(done), { timeout: 150_000, intervals: [1000] }).toBe(true);
	fs.rmSync(done);
}

test.beforeAll(async ({ browser }) => {
	page = await signedIn(browser, "amministratore");
	({ id: device } = await api<{ id: number }>(page, "POST", "/api/devices/claim", { imei: tracker.imei, code: tracker.code, name: "Riavvii e2e" }));
	await tracker.connect();
});
test.afterAll(async () => {
	tracker.close();
	await page.context().close();
});

test("database restarted: the backend goes on", async () => {
	test.setTimeout(240_000);
	const watched = watching(page, device);
	await open(page, `/devices/${device}`);
	await watched;
	tracker.send([point(ago(300), 45.46, 9.19, { speed: 41 })]);
	await expect(shown(page, "41 km/h")).toBeVisible();

	await restart("db");
	// The API answers again, with new connections to the database
	await expect.poll(async () => (await page.request.get("/api/devices")).status(), { timeout: 60_000 }).toBe(200);
	tracker.send([point(ago(240), 45.461, 9.19, { speed: 52 })]);
	await expect(shown(page, "52 km/h")).toBeVisible();
});

test("backend restarted: session kept, page and tracker back by themselves, data there", async () => {
	test.setTimeout(240_000);
	const back = watching(page, device);
	await restart("app");
	// The tracker was asked to come back later (shutdown): it connects again and drives, maybe
	// before the page is back
	await tracker.connect();
	tracker.send([point(ago(180), 45.462, 9.19, { speed: 58 })]);
	// The open page: its realtime channel back by itself (with its backoff), the device watched
	// again and what came meanwhile read again
	await back;
	await expect(shown(page, "58 km/h")).toBeVisible();
	tracker.send([point(ago(120), 45.463, 9.19, { speed: 63 })]);
	await expect(shown(page, "63 km/h")).toBeVisible();

	// Reloaded: the same session, the points written before and after the restarts
	const session = response(page, "/api/auth/session");
	await page.reload();
	await semantics(page);
	expect((await session).ok()).toBe(true);
	await expect(page.getByRole("button", { name: t("login"), exact: true })).toHaveCount(0);
	await open(page, `/devices/${device}?tab=1`);
	await expect(shown(page, textStart("pointsRange", { n: 4 }))).toBeVisible();
});
