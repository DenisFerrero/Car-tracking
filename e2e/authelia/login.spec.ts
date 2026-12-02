import { expect, test, type Page } from "@playwright/test";
import { open, semantics, t } from "../tests/support.ts";

// The real login: the button of the app, the form of Authelia, back to the app with the
// one-time code. A user of the group, an administrator, a user without the group, the reload
// of the page and the fresh login asked before deleting the account.

const PASSWORD = process.env.DEV_PASSWORD ?? "travelplanner-dev";

async function signIn (page: Page, user: string): Promise<void> {
	await open(page, "/");
	await page.getByRole("button", { name: t("login"), exact: true }).click();
	await page.locator("#username-textfield").fill(user);
	await page.locator("#password-textfield").fill(PASSWORD);
	await page.locator("#sign-in-button").click();
	await page.waitForURL(url => url.origin === "http://localhost:4000");
	await semantics(page);
}

async function administration (page: Page): Promise<boolean> {
	await page.getByRole("button", { name: t("navAccount") }).click();
	await expect(page.getByRole("button", { name: new RegExp(t("logout")) }).last()).toBeVisible();
	return await page.getByRole("button", { name: new RegExp(t("administration")) }).count() > 0;
}

test("user of the group: in, not administrator, the reload keeps the session", async ({ page }) => {
	await signIn(page, "bea");
	await expect(page.getByRole("button", { name: t("navMap") })).toBeVisible();
	expect(new URL(page.url()).search).toBe("");
	expect(await administration(page)).toBe(false);
	await page.reload();
	await semantics(page);
	await expect(page.getByRole("button", { name: t("navMap") })).toBeVisible();
	await expect(page.getByText(t("loginErrExpired"))).toHaveCount(0);
});

test("administrator from the admin group", async ({ page }) => {
	await signIn(page, "amministratore");
	expect(await administration(page)).toBe(true);
});

test("user without the group: refused, no account", async ({ page }) => {
	await signIn(page, "ospite");
	await expect(page.getByText(t("loginErrUnauthorized"))).toBeVisible();
	expect(new URL(page.url()).search).toBe("");
});

test("fresh login: Authelia asks for the password again, the backend takes the new login", async ({ page }) => {
	await signIn(page, "amministratore");
	await expect(page.getByRole("button", { name: t("navMap") })).toBeVisible();
	// The start of the login with fresh=1, as the confirmation of the deletion of the account,
	// with the challenge of a known verifier (RFC 7636, appendix B)
	const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const start = "/api/auth/oidc/start?target=web&challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

	async function code (action: () => Promise<void>): Promise<string> {
		const callback = page.waitForResponse(response => response.url().includes("/api/auth/oidc/callback"));
		await action();
		const back = new URL((await callback).headers().location!);
		expect(back.searchParams.get("login_error")).toBeNull();
		return back.searchParams.get("login_code")!;
	}

	// Authelia shows the consent, then asks for the password even with its session open
	const fresh = await code(async () => {
		await page.goto(`${start}&fresh=1`);
		await page.getByRole("button", { name: /accetta|accept/i }).click();
		const password = page.locator("#password-textfield");
		await expect(password).toBeEditable();
		// The form loads the consent once more: a value typed before is lost
		await page.waitForLoadState("networkidle");
		await password.fill(PASSWORD);
		await page.getByRole("button", { name: /invia|submit/i }).click();
	});
	// As the app does from the page: same origin
	const exchange = await page.request.post("/api/auth/oidc/exchange", {
		data: { code: fresh, verifier, client: "web" }, headers: { origin: "http://localhost:4000" }
	});
	expect(exchange.status(), await exchange.text()).toBe(200);

	// Without fresh the session of Authelia is enough
	const again = await code(() => page.goto(start).then(() => undefined));
	expect(again).toBeTruthy();
});
