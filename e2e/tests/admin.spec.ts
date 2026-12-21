import { expect, test, type Page } from "@playwright/test";
import { api, login, open, press, response, shown, signedIn, t, textStart } from "./support.ts";

// The administration from the browser: state of the backups, users and groups of the provider, a user
// blocked (out at once, her open page included) and unblocked; the platform log with a
// tracker refused, without its address.

test.describe.configure({ mode: "serial" });

let admin: Page;
let bea: Page;

test.beforeAll(async ({ browser }) => {
	admin = await signedIn(browser, "amministratore");
	bea = await signedIn(browser, "bea");
});
test.afterAll(async () => {
	await admin.context().close();
	await bea.context().close();
});

test("users: Bea blocked, out at once; unblocked, in again", async () => {
	await open(admin, "/account/admin");
	// The backups from the files of homelab-edge (run.sh): the dump good, the integrity check failed
	for (const text of [t("backups"), textStart("backupLast"), textStart("backupCheckFailed"), "pg_amcheck: e2e corruption",
		t("platformLog"), t("accessManagedTitle"), t("users"), t("firmwareImages"), "bea@e2e.invalid"]) {
		await expect(shown(admin, text), String(text)).toBeVisible();
	}
	// The menu of her row (none on the row of the administrator)
	const menu = admin.getByRole("button", { name: /menu/i });
	await expect(menu).toHaveCount(1);
	await menu.click();
	await admin.getByRole("menuitem", { name: t("blockUser") }).click();
	await expect(admin.getByLabel(/Bea Bianchi/).first()).toBeVisible();

	// Her sessions are closed: her open page is back to the login by itself, with the reason;
	// the provider lets her in, the platform doesn't
	await expect(bea.getByRole("button", { name: t("login"), exact: true })).toBeVisible();
	await expect(shown(bea, t("loginErrEnded"))).toBeVisible();
	await login(bea, "bea");
	await expect(shown(bea, t("loginErrDisabled"))).toBeVisible();

	await menu.click();
	await admin.getByRole("menuitem", { name: t("unblockUser") }).click();
	await expect(admin.getByRole("menuitem")).toHaveCount(0);
	await open(bea, "/");
	await login(bea, "bea");
	await expect(bea.getByRole("button", { name: new RegExp(`^${t("navDevices")}`) })).toBeVisible();
});

test("platform log: a tracker refused, without its address", async () => {
	// Not the protocol of the firmware
	const socket = new WebSocket(`${process.env.BASE_URL!.replace(/^http/, "ws")}/tracker`);
	await new Promise(resolve => socket.addEventListener("open", resolve, { once: true }));
	const closed = new Promise(resolve => socket.addEventListener("close", resolve, { once: true }));
	socket.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
	await closed;
	// Written every 10 seconds
	await expect.poll(async () => JSON.stringify(await api(admin, "GET", "/api/admin/logs?kind=warning")), { timeout: 30_000 })
		.toContain("Tracker authentication failed");

	await open(admin, "/account/admin/logs");
	const loaded = response(admin, "/api/admin/logs");
	await press(admin.getByRole("checkbox", { name: t("logWarnings") }));
	const group = admin.getByRole("button", { name: /Tracker authentication failed/ });
	await expect(group).toBeVisible();
	await expect(group).toHaveAccessibleName(/tracker · /);
	// Its details, shown when opened (selectable text, not in the semantics): the reason, not
	// the address of the client (dropped by the platform log)
	const { groups } = (await (await loaded).json()) as { groups: { message: string; details: Record<string, unknown> }[] };
	const details = groups.find(item => item.message === "Tracker authentication failed")!.details;
	expect(details).toMatchObject({ reason: "Invalid HELLO" });
	expect(JSON.stringify(details)).not.toMatch(/"ip"|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
	await group.click();
	await expect(admin.getByRole("button", { name: t("copy") })).toBeVisible();
});
