import { expect, test, type Page } from "@playwright/test";
import { api, fill, open, outside, press, response, reveal, shown, signedIn, t, tap, watching } from "./support.ts";
import { EVENT, STATUS, Tracker, point } from "./tracker.ts";

// Two people, each in a browser of their own: the administrator and Bea become friends with
// the personal code, the administrator shares a tracker with her; Bea follows it in real time,
// view only (the screens and the API refuse the rest); an alarm the owner doesn't answer reaches
// her, and her answer closes it for both; the share revoked takes it away from
// her page without reloading it.

test.describe.configure({ mode: "serial" });

const NAME = "Condivisa e2e";
const tracker = new Tracker("490154203237518");
let owner: Page;
let bea: Page;
let device = 0;

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

test.beforeAll(async ({ browser }) => {
	owner = await signedIn(browser, "amministratore");
	bea = await signedIn(browser, "bea");
	// A tracker of the administrator, already on the road (its pairing is in tracker.spec.ts)
	({ id: device } = await api<{ id: number }>(owner, "POST", "/api/devices/claim", { imei: tracker.imei, code: tracker.code, name: NAME }));
	await outside("installed");
	await tracker.connect();
	tracker.send([point(ago(120), 45.07, 7.68, { speed: 40 })]);
});
test.afterAll(async () => {
	tracker.close();
	await owner.context().close();
	await bea.context().close();
});

test("friends with the personal code: request sent, accepted", async () => {
	const listed = response(bea, "/api/friends");
	await open(bea, "/account/friends");
	const { code } = (await (await listed).json()) as { code: string };
	await expect(shown(bea, t("yourCode"))).toBeVisible();

	await open(owner, "/account/friends");
	await fill(owner, t("friendCode"), code);
	await tap(owner, t("add"));
	await expect(shown(owner, t("friendRequested", { name: "Bea Bianchi" }))).toBeVisible();

	await open(bea, "/account/friends");
	await bea.getByRole("button", { name: t("accept") }).click();
	await expect(shown(bea, "Amministratore")).toBeVisible();
	await expect(shown(bea, t("noFriends"))).toHaveCount(0);
});

test("shared view only: followed in real time, nothing else", async () => {
	await open(owner, `/devices/${device}?tab=4`);
	await press(await reveal(owner, owner.getByRole("button", { name: t("shareWith") })));
	await owner.getByRole("button", { name: t("shareFriend") }).click();
	await owner.getByRole("menuitem", { name: "Bea Bianchi" }).or(owner.getByRole("option", { name: "Bea Bianchi" })).first().click();
	// Permanent (the dialog proposes 24 hours)
	const permanent = { name: t("permanent"), exact: true };
	await press(owner.getByRole("checkbox", permanent).or(owner.getByRole("button", permanent)).first());
	const shared = response(owner, `/api/devices/${device}/shares`, "POST");
	await tap(owner, t("share"));
	expect((await shared).ok()).toBe(true);
	await expect(owner.getByRole("button", { name: `Bea Bianchi ${t("sharePermanent")}` })).toBeVisible();

	// Bea: in her devices, with the name of the owner; the next position without a reload
	await open(bea, "/devices");
	const watched = watching(bea, device);
	await bea.getByRole("button", { name: new RegExp(NAME) }).first().click();
	await watched;
	await expect(shown(bea, t("viewerNotice", { owner: "Amministratore", until: "" }))).toBeVisible();
	// Of before the share: the owner's only
	tracker.send([point(ago(60), 45.0705, 7.6805, { speed: 44 })]);
	tracker.send([point(ago(0), 45.071, 7.681, { speed: 48 })]);
	await expect(shown(bea, "48 km/h")).toBeVisible();
	const { positions } = await api<{ positions: { speed: number }[] }>(bea, "GET", `/api/devices/${device}/positions?from=${ago(3600).toISOString()}&to=${ago(-60).toISOString()}`);
	expect(positions.map(position => position.speed)).toEqual([48]);
	// Only the live page and the areas: no history, analysis, settings
	await expect(bea.getByRole("tab")).toHaveCount(2);
	for (const tab of ["tabLive", "tabAreas"]) await expect(bea.getByRole("tab", { name: t(tab) })).toBeVisible();
	// The API refuses the rest to her (the recent positions are hers to read)
	for (const [method, path, data] of [["GET", `/api/devices/${device}/shares`], ["PATCH", `/api/devices/${device}`, { name: "Mia" }],
		["POST", `/api/devices/${device}/commands`, { type: "locate" }], ["POST", `/api/devices/${device}/links`, { hours: 1 }]] as const) {
		const refused = await bea.request.fetch(path, { method, data, headers: { origin: process.env.BASE_URL! } });
		expect([403, 404], `${method} ${path}`).toContain(refused.status());
	}
});

test("alarm without an answer: told to the contact, who answers for the owner", async () => {
	// Bea chosen in the settings of the vehicle
	await open(owner, `/devices/${device}?tab=4`);
	const contact = owner.getByRole("button", { name: new RegExp(`^${t("followupContact")}`) });
	await press(await reveal(owner, contact));
	const saved = response(owner, `/api/devices/${device}/alarm-followup`, "PATCH");
	await press(owner.getByRole("button", { name: "Bea Bianchi", exact: true }));
	expect((await saved).ok()).toBe(true);

	// Hit while parked: the owner sees the alarm, Bea doesn't yet
	await open(bea, `/devices/${device}`);
	await open(owner, `/devices/${device}`);
	tracker.send([point(ago(0), 45.071, 7.681, { speed: 0, status: STATUS.ALARM, events: EVENT.CRASH })]);
	const seen = { name: t("alarmSeenAction"), exact: true };
	await expect(owner.getByRole("button", seen)).toBeVisible();
	await expect(bea.getByRole("button", seen)).toHaveCount(0);

	// Seven minutes without an answer (the job runs every 30 seconds)
	await outside("unanswered");
	await expect(bea.getByRole("button", seen)).toBeVisible({ timeout: 45_000 });
	await expect(shown(bea, t("incidentOwnerSilent", { name: "Amministratore" }))).toBeVisible();
	await expect(shown(owner, t("incidentContactTold"))).toBeVisible();

	await tap(bea, t("alarmSeenAction"));
	await expect(bea.getByRole("button", seen)).toHaveCount(0);
	await expect(owner.getByRole("button", seen)).toHaveCount(0);
	await open(owner, "/notifications");
	await expect(shown(owner, t("alarmSeenTitle", { name: "Bea Bianchi" }))).toBeVisible();
});

test("share revoked: gone from her page", async () => {
	await open(bea, "/devices");
	await expect(bea.getByRole("button", { name: new RegExp(NAME) }).first()).toBeVisible();
	await open(owner, `/devices/${device}?tab=4`);
	await press(await reveal(owner, owner.getByRole("button", { name: t("revoke") })));
	await tap(owner, t("confirm"));
	await expect(shown(owner, t("shareRevoked"))).toBeVisible();
	await expect(bea.getByRole("button", { name: new RegExp(NAME) })).toHaveCount(0);
});
