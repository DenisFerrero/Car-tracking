import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, test } from "node:test";
import { hashToken, pkceChallenge, randomToken } from "../auth/secrets.ts";
import { OidcClient, OidcError } from "../auth/oidc.ts";
import { Harness, OIDC_SECRET, PUBLIC_URL, SKIP, waitFor } from "../test/harness.ts";
import type { Live, User } from "../test/harness.ts";
import { FakeOidcProvider } from "../test/oidc-provider.ts";
import type { FakeUser } from "../test/oidc-provider.ts";
import { relinkAllowed } from "./auth.ts";

const anna: FakeUser = { sub: "anna", email: "Anna@Example.com", name: "Anna Rossi", groups: ["car-tracking"] };
const root: FakeUser = { sub: "root", email: "root@example.com", name: "Root", groups: ["car-tracking", "car-tracking-admin"] };
const guest: FakeUser = { sub: "guest", email: "guest@example.com", groups: ["immich"] };
const nina: FakeUser = { sub: "nina", email: "nina@example.com", name: "Nina", groups: ["car-tracking"] };
const zoe: FakeUser = { sub: "zoe", email: "zoe@example.com", name: "Zoe", groups: ["car-tracking"] };

test("OIDC_RELINK_UNTIL: until the end of the day, never when empty", () => {
	const now = Date.parse("2026-12-24T12:00:00Z");
	assert.deepEqual(["", "2026-12-23", "2026-12-24", "2026-12-25"].map(day => relinkAllowed(day, now)), [false, false, true, true]);
});

describe("login with OpenID Connect", { skip: SKIP }, () => {
	let h: Harness;
	let provider: FakeOidcProvider;

	before(async () => {
		provider = await new FakeOidcProvider({ secret: OIDC_SECRET }).start();
		h = await Harness.start({ OIDC_ISSUER: provider.issuer });
	});
	after(async () => {
		await h?.close();
		await provider?.close();
	});

	const exchange = (code: string | null, verifier: string, client: "web" | "app" = "app") =>
		h.api("POST", "/api/auth/oidc/exchange", { body: { code, verifier, client } });

	test("first login creates the account, the role follows the groups, the code works once", async () => {
		const login = await h.oidcLogin(provider, root);
		assert.equal(login.location.protocol, "cartracking:");
		assert.ok(login.code);
		// Wrong verifier: refused, and the code is gone
		assert.equal((await exchange(login.code, randomToken(48))).body.error, "invalid_login");
		assert.equal((await exchange(login.code, login.verifier)).status, 401);

		const token = await h.oidcSession(provider, root);
		const session = await h.api("GET", "/api/auth/session", { token });
		assert.equal(session.body.stage, "full");
		assert.equal(session.body.user.email, "root@example.com");
		assert.equal(session.body.user.name, "Root");
		assert.equal(session.body.user.isAdmin, true);
		assert.equal((await h.api("GET", "/api/admin/users", { token })).status, 200);

		// Out of the admin group: user at the next login
		const demoted = await h.oidcSession(provider, { ...root, groups: ["car-tracking"] });
		assert.equal((await h.api("GET", "/api/auth/session", { token: demoted })).body.user.isAdmin, false);
		await h.oidcSession(provider, root);
		const events = await h.sql<{ event: string }[]>`SELECT event FROM auth_events WHERE event IN ('account_created', 'login') ORDER BY id`;
		assert.deepEqual(events.map(row => row.event), ["account_created", "login", "login", "login", "login"]);
	});

	test("accounts are found by subject, then by email when the subject changes", async () => {
		const first = await h.oidcSession(provider, anna);
		const [old] = await h.sql<{ id: number }[]>`SELECT id FROM users WHERE oidc_subject = 'anna'`;
		await h.sql`UPDATE users SET name = 'Anna' WHERE id = ${old!.id}`;
		const token = await h.oidcSession(provider, anna);
		const session = (await h.api("GET", "/api/auth/session", { token })).body;
		assert.equal(session.user.id, old!.id);
		assert.equal((await h.api("GET", "/api/auth/session", { token: first })).body.user.id, old!.id);
		// The name chosen in the app stays
		assert.equal(session.user.name, "Anna");
		const [row] = await h.sql<{ oidc_subject: string; identity_checked_at: Date }[]>`SELECT oidc_subject, identity_checked_at FROM users WHERE id = ${old!.id}`;
		assert.equal(row!.oidc_subject, "anna");
		assert.ok(row!.identity_checked_at);

		// Email changed in lldap: same account, new email
		const renamed = await h.oidcSession(provider, { ...anna, email: "anna.rossi@example.com" });
		assert.equal((await h.api("GET", "/api/auth/session", { token: renamed })).body.user.email, "anna.rossi@example.com");
		// Authelia database created again: new subject, same email -> same account
		// but only while the administrator allows it: the address may belong to someone else now
		const moved = { ...anna, sub: "anna-2", email: "anna.rossi@example.com" };
		assert.equal((await h.oidcLogin(provider, moved)).error, "failed");
		assert.equal((await h.sql<{ oidc_subject: string }[]>`SELECT oidc_subject FROM users WHERE id = ${old!.id}`)[0]!.oidc_subject, "anna");
		const { config } = h.server.ctx;
		config.OIDC_RELINK_UNTIL = new Date().toISOString().slice(0, 10);
		const relinked = await h.oidcSession(provider, moved).finally(() => { config.OIDC_RELINK_UNTIL = ""; });
		assert.equal((await h.api("GET", "/api/auth/session", { token: relinked })).body.user.id, old!.id);
		// The email of another account: refused
		const taken = await h.oidcLogin(provider, { ...anna, sub: "anna-2", email: "root@example.com" });
		assert.equal(taken.error, "failed");
		// New user without a name: the local part of the email
		const plain = await h.oidcSession(provider, { sub: "plain", email: "plain@example.com", groups: ["car-tracking"] });
		assert.equal((await h.api("GET", "/api/auth/session", { token: plain })).body.user.name, "plain");
	});

	test("web: back to the route, session in the cookie, no token in the body", async () => {
		const login = await h.oidcLogin(provider, anna, { target: "web", returnPath: "/device/12?tab=trips" });
		assert.equal(`${login.location.origin}${login.location.pathname}`, `${PUBLIC_URL}/`);
		assert.equal(login.location.hash, "#/device/12?tab=trips");
		// The code of a web login can't open an app session
		assert.equal((await exchange(login.code, login.verifier, "app")).status, 401);

		const again = await h.oidcLogin(provider, anna, { target: "web" });
		assert.equal(again.location.hash, "#/");
		const web = await exchange(again.code, again.verifier, "web");
		assert.equal(web.status, 200);
		assert.equal(web.body.token, undefined);
		const cookie = web.headers.get("set-cookie") ?? "";
		assert.match(cookie, /ct_session=[^;]+; .*HttpOnly/i);
		assert.match(cookie, /SameSite=Strict/i);
		const header = cookie.split(";")[0]!;
		// Subject "anna" moved to "anna-2" above: this is a new account with the original email
		assert.equal((await h.api("GET", "/api/auth/session", { headers: { cookie: header } })).body.user.email, "anna@example.com");

		// State changes need the origin of the platform
		const noOrigin = await h.api("PATCH", "/api/account", { headers: { cookie: header }, body: { locale: "en" } });
		assert.equal(noOrigin.body.error, "bad_origin");
		// A cookie token can't be used as bearer, a bearer token can't be a cookie
		assert.equal((await h.api("GET", "/api/auth/session", { token: header.split("=")[1] })).body.stage, null);
		const app = await h.oidcSession(provider, anna);
		assert.equal((await h.api("GET", "/api/auth/session", { headers: { cookie: `ct_session=${app}` } })).body.stage, null);
		// Unknown cookie: cleared
		const stale = await h.api("GET", "/api/auth/session", { headers: { cookie: "ct_session=nope" } });
		assert.match(stale.headers.get("set-cookie") ?? "", /ct_session=;/);

		// Idle sessions are renewed after a while
		await h.sql`UPDATE sessions SET last_seen_at = now() - interval '1 hour' WHERE token_hash = ${hashToken(header.split("=")[1]!)}`;
		assert.match((await h.api("GET", "/api/devices", { headers: { cookie: header } })).headers.get("set-cookie") ?? "", /ct_session=/);

		assert.equal((await h.api("POST", "/api/auth/logout", { headers: { cookie: header, origin: PUBLIC_URL } })).status, 200);
		assert.equal((await h.api("GET", "/api/devices", { headers: { cookie: header } })).status, 401);
		assert.equal((await h.api("POST", "/api/auth/logout")).status, 200);
	});

	test("refused logins: provider, group, blocked account, email, replays, expiry", async () => {
		assert.equal((await h.oidcLogin(provider, "deny")).error, "unauthorized");
		assert.equal((await h.oidcLogin(provider, guest)).error, "unauthorized");
		assert.equal((await h.oidcLogin(provider, { sub: "noemail", groups: ["car-tracking"] })).error, "failed");
		assert.equal((await h.oidcLogin(provider, { sub: "bad", email: "not an email", groups: ["car-tracking"] })).error, "failed");

		const login = await h.oidcSession(provider, { ...anna, sub: "anna-2", email: "anna.rossi@example.com" });
		const [user] = await h.sql<{ id: number }[]>`SELECT id FROM users WHERE oidc_subject = 'anna-2'`;
		await h.sql`UPDATE users SET disabled = true WHERE id = ${user!.id}`;
		const blocked = await h.oidcLogin(provider, { ...anna, sub: "anna-2", email: "anna.rossi@example.com" });
		assert.equal(blocked.error, "disabled");
		assert.equal((await h.api("GET", "/api/devices", { token: login })).status, 401);
		await h.sql`UPDATE users SET disabled = false WHERE id = ${user!.id}`;

		// A code whose account was blocked before the exchange
		const pending = await h.oidcLogin(provider, root);
		await h.sql`UPDATE users SET disabled = true WHERE oidc_subject = 'root'`;
		assert.equal((await exchange(pending.code, pending.verifier)).body.error, "invalid_login");
		await h.sql`UPDATE users SET disabled = false WHERE oidc_subject = 'root'`;
		// Expired code
		const late = await h.oidcLogin(provider, root);
		await h.sql`UPDATE oidc_logins SET exchange_expires_at = now() - interval '1 second' WHERE exchange_code_hash = ${hashToken(late.code!)}`;
		assert.equal((await exchange(late.code, late.verifier)).status, 401);
		assert.equal((await exchange("x".repeat(43), late.verifier)).status, 401);
		assert.equal((await exchange("short", late.verifier)).status, 400);

		// Callbacks: unknown state, replay, expired request, other errors, other issuer, no code
		const unknown = await fetch(`${h.base}/api/auth/oidc/callback?state=nope&code=x`, { redirect: "manual" });
		assert.equal(unknown.headers.get("location"), `${PUBLIC_URL}/?login_error=expired#/`);
		const noState = await fetch(`${h.base}/api/auth/oidc/callback`, { redirect: "manual" });
		assert.equal(noState.headers.get("location"), `${PUBLIC_URL}/?login_error=expired#/`);
		assert.equal((await fetch(`${h.base}/api/auth/oidc/callback?state=x&extra=1`, { redirect: "manual" })).status, 400);

		const start = async () => {
			const verifier = randomToken(48);
			const response = await fetch(`${h.base}/api/auth/oidc/start?target=app&challenge=${pkceChallenge(verifier)}`, { redirect: "manual" });
			return response.headers.get("location")!;
		};
		const callback = async (url: string) => new URL((await fetch(url.replace(PUBLIC_URL, h.base), { redirect: "manual" })).headers.get("location")!).searchParams.get("login_error");
		const first = provider.authorize(await start(), anna);
		assert.equal(await callback(first), null);
		assert.equal(await callback(first), "expired");

		const old = await start();
		await h.sql`UPDATE oidc_logins SET expires_at = now() - interval '1 second' WHERE state_hash = ${hashToken(new URL(old).searchParams.get("state")!)}`;
		assert.equal(await callback(provider.authorize(old, anna)), "expired");
		assert.equal(await callback(provider.deny(await start(), "server_error")), "failed");
		const foreign = new URL(provider.authorize(await start(), anna));
		foreign.searchParams.set("iss", "https://evil.example");
		assert.equal(await callback(foreign.toString()), "failed");
		const noCode = new URL(provider.authorize(await start(), anna));
		noCode.searchParams.delete("code");
		assert.equal(await callback(noCode.toString()), "failed");

		// Bad start requests
		assert.equal((await h.api("GET", "/api/auth/oidc/start?target=app")).status, 400);
		assert.equal((await h.api("GET", `/api/auth/oidc/start?challenge=${"a".repeat(43)}&return=//evil.example`)).status, 400);
		assert.equal((await h.api("GET", `/api/auth/oidc/start?challenge=${"a".repeat(43)}&target=desktop`)).status, 400);
	});

	test("failures of the provider", async () => {
		const token = (await h.oidcLogin(provider, anna));
		assert.ok(token.code);

		provider.tamperNonce = true;
		assert.equal((await h.oidcLogin(provider, anna)).error, "failed");
		provider.tamperNonce = false;
		provider.signWithUnknownKey = true;
		assert.equal((await h.oidcLogin(provider, anna)).error, "failed");
		provider.signWithUnknownKey = false;
		provider.tokenStatus = 500;
		assert.equal((await h.oidcLogin(provider, anna)).error, "failed");
		provider.tokenStatus = 200;

		// New signing key: fetched again
		await provider.rotate();
		assert.ok((await h.oidcLogin(provider, anna)).code);

		// Groups and email only from the userinfo endpoint
		provider.groupsOnlyInUserInfo = true;
		assert.ok((await h.oidcLogin(provider, root)).code);
		provider.userInfoSubject = "someone-else";
		assert.equal((await h.oidcLogin(provider, root)).error, "failed");
		provider.userInfoSubject = null;
		provider.groupsOnlyInUserInfo = false;

		// Confirmation of a sensitive change: the provider must authenticate again
		assert.ok((await h.oidcLogin(provider, anna, { fresh: true })).code);
		provider.authTimeOffset = -3600;
		assert.equal((await h.oidcLogin(provider, anna, { fresh: true })).error, "failed");
		provider.authTimeOffset = 0;

		// Provider down: back to the app at once
		provider.down = true;
		const verifier = randomToken(48);
		const fresh = await Harness.start({ OIDC_ISSUER: provider.issuer }, false);
		try {
			const down = await fetch(`${fresh.base}/api/auth/oidc/start?target=web&return=/map&challenge=${pkceChallenge(verifier)}`, { redirect: "manual" });
			assert.equal(down.headers.get("location"), `${PUBLIC_URL}/?login_error=unavailable#/map`);
		} finally {
			await fresh.close();
			provider.down = false;
		}
	});

	test("client: discovery of another issuer, oversized answers, unreachable provider", async () => {
		const settings = { clientId: "car-tracking", clientSecret: OIDC_SECRET, redirectUri: `${PUBLIC_URL}/api/auth/oidc/callback`, scopes: "openid groups" };
		const request = { state: "s", nonce: "n", challenge: "c", fresh: false };

		provider.discoveryIssuer = "https://other.example";
		await assert.rejects(new OidcClient({ ...settings, issuer: provider.issuer }).authorizationUrl(request), (error: OidcError) => error.kind === "failed");
		provider.discoveryIssuer = null;
		provider.hugeResponse = true;
		await assert.rejects(new OidcClient({ ...settings, issuer: provider.issuer }).authorizationUrl(request), (error: OidcError) => error.kind === "unavailable");
		provider.hugeResponse = false;
		await assert.rejects(new OidcClient({ ...settings, issuer: "http://127.0.0.1:9" }).authorizationUrl(request), (error: OidcError) => error.kind === "unavailable");

		const client = new OidcClient({ ...settings, issuer: provider.issuer, ca: Buffer.from("unused for http") });
		const url = new URL(await client.authorizationUrl({ ...request, fresh: true }));
		assert.equal(url.searchParams.get("prompt"), "login");
		assert.equal(url.searchParams.get("max_age"), null);
		// Signing keys missing at the provider
		const code = new URL(provider.authorize(url.toString(), anna)).searchParams.get("code")!;
		provider.down = true;
		await assert.rejects(client.redeem(code, "v", "n"), (error: OidcError) => error.kind === "failed");
		provider.down = false;
		// Token response without id_token
		await assert.rejects(client.redeem("unknown", "v", "n"), (error: OidcError) => /answered 400/.test(error.message));
	});

	test("recent login only from a real authentication at the provider, not from a silent login", async () => {
		const sensitive = (token: string) => h.api("POST", "/api/account/sessions/revoke-others", { token });
		const authenticatedAt = async (token: string) =>
			(await h.sql<{ at: Date }[]>`SELECT authenticated_at AS at FROM sessions WHERE token_hash = ${hashToken(token)}`)[0]!.at.getTime();

		// The provider remembered the user (no password asked): authenticated an hour ago
		provider.authTimeOffset = -3600;
		const silent = await h.oidcSession(provider, zoe);
		assert.ok(Math.abs(await authenticatedAt(silent) - (Date.now() - 3600e3)) < 5000);
		assert.equal((await sensitive(silent)).body.error, "step_up_required");
		// No auth_time from the provider: never recent
		provider.authTimeOffset = 0;
		provider.noAuthTime = true;
		const unknown = await h.oidcSession(provider, zoe);
		assert.equal(await authenticatedAt(unknown), 0);
		assert.equal((await sensitive(unknown)).body.error, "step_up_required");
		provider.noAuthTime = false;
		// A clock of the provider ahead: never later than now
		provider.authTimeOffset = 600;
		const ahead = await h.oidcSession(provider, zoe);
		assert.ok(await authenticatedAt(ahead) <= Date.now());
		// Authenticated now (password, passkey or the confirmation with fresh=1)
		provider.authTimeOffset = 0;
		const fresh = await h.oidcSession(provider, zoe);
		assert.equal((await sensitive(fresh)).status, 200);
	});

	test("a login that confirms an action replaces the session: push notifications kept, the app connects again", async () => {
		const again = async (current: string, who = zoe) => {
			const done = await h.oidcLogin(provider, who);
			const result = await h.api("POST", "/api/auth/oidc/exchange", { token: current, body: { code: done.code, verifier: done.verifier, client: "app" } });
			assert.equal(result.status, 200, JSON.stringify(result.body));
			return result.body.token as string;
		};
		const old = await h.oidcSession(provider, zoe);
		const address = "fcm-token-of-zoe-0123456789abcdef";
		await h.sql`
			INSERT INTO push_targets (session_hash, user_id, kind, address, key, locale)
			SELECT token_hash, user_id, 'fcm', ${address}, ${crypto.randomBytes(32)}, 'it' FROM sessions WHERE token_hash = ${hashToken(old)}`;
		const live = await h.live(old);
		const fresh = await again(old);
		await waitFor(() => live.closed !== null);
		assert.equal(live.closed!.code, 4000);
		assert.equal((await h.api("GET", "/api/devices", { token: old })).status, 401);
		const session = async () => (await h.sql<{ session_hash: Buffer }[]>`SELECT session_hash FROM push_targets WHERE address = ${address}`)[0]!.session_hash;
		assert.ok((await session()).equals(hashToken(fresh)));
		// Someone else with that session: theirs is another one
		const other = await again(fresh, nina);
		assert.ok((await session()).equals(hashToken(fresh)));
		assert.equal((await h.api("GET", "/api/devices", { token: fresh })).status, 200);
		for (const token of [fresh, other]) await h.api("POST", "/api/auth/logout", { token });
	});

	test("the realtime channel ends with its session", async () => {
		const user: User = await h.onboard("live@example.com", "Live");
		const [other, closed, expired] = [await h.session(user.id), await h.session(user.id), await h.session(user.id)];
		const [mine, logout, account, expiry] = [await h.live(user.token), await h.live(other), await h.live(closed), await h.live(expired)];
		const ended = (live: Live) => waitFor(() => live.closed?.code === 4001);

		// Logout, closed from the account, expired (found at the next ping)
		await h.api("POST", "/api/auth/logout", { token: other });
		await ended(logout);
		assert.equal((await h.api("DELETE", `/api/account/sessions/${hashToken(closed).toString("hex")}`, { token: user.token })).status, 200);
		await ended(account);
		await h.sql`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${hashToken(expired)}`;
		await h.server.ctx.hub.checkSessions();
		await ended(expiry);
		assert.equal(mine.closed, null);

		// The other sessions closed: only the one that asked stays
		const [left, right] = [await h.session(user.id), await h.session(user.id)];
		const [stays, goes] = [await h.live(left), await h.live(right)];
		assert.equal((await h.api("POST", "/api/auth/logout", { token: user.token })).status, 200);
		assert.equal((await h.api("POST", "/api/account/sessions/revoke-others", { token: left })).status, 200);
		await ended(goes);
		assert.equal(stays.closed, null);

		// No login at the provider for OIDC_REAUTH_DAYS (out of the group in lldap)
		await h.sql`UPDATE users SET identity_checked_at = now() - interval '31 days' WHERE id = ${user.id}`;
		await h.server.ctx.hub.checkSessions();
		await ended(stays);
		assert.equal(h.server.ctx.hub.connections, 0);
		await h.server.ctx.hub.checkSessions();
	});

	test("sessions end after OIDC_REAUTH_DAYS and without a login at the provider", async () => {
		const token = await h.oidcSession(provider, anna);
		await h.sql`UPDATE users SET identity_checked_at = now() - interval '29 days' WHERE oidc_subject = 'anna'`;
		assert.equal((await h.api("GET", "/api/devices", { token })).status, 200);
		await h.sql`UPDATE users SET identity_checked_at = now() - interval '31 days' WHERE oidc_subject = 'anna'`;
		assert.equal((await h.api("GET", "/api/devices", { token })).status, 401);
		// A new login opens it again
		const again = await h.oidcSession(provider, anna);
		assert.equal((await h.api("GET", "/api/devices", { token: again })).status, 200);

		// An account without a login at the provider
		const [other] = await h.sql<{ id: number }[]>`INSERT INTO users (email, name) VALUES ('other@example.com', 'Other') RETURNING id`;
		assert.equal((await h.api("GET", "/api/devices", { token: await h.session(other!.id) })).status, 401);
	});

	test("new login: notified while other sessions are open, not when a session logs in again", async () => {
		const first = await h.oidcSession(provider, nina);
		const notifications = async (token: string) => (await h.api("GET", "/api/notifications", { token })).body.notifications
			.filter((item: { kind: string }) => item.kind === "new_login");
		assert.equal((await notifications(first)).length, 0);

		const agent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
		const other = await h.oidcLogin(provider, nina);
		const second = await h.api("POST", "/api/auth/oidc/exchange", {
			headers: { "user-agent": agent }, body: { code: other.code, verifier: other.verifier, client: "app" }
		});
		const [notice] = await notifications(first);
		assert.deepEqual([notice.data.client, notice.data.agent, notice.deviceId], ["app", "Firefox, Windows", null]);

		// Confirmation of a sensitive action: the new session replaces the one that asked
		const fresh = await h.oidcLogin(provider, nina, { fresh: true });
		const replaced = await h.api("POST", "/api/auth/oidc/exchange", { token: first, body: { code: fresh.code, verifier: fresh.verifier, client: "app" } });
		assert.equal(replaced.status, 200);
		assert.equal((await h.api("GET", "/api/account", { token: first })).status, 401);
		assert.equal((await notifications(replaced.body.token)).length, 1);
		assert.equal((await h.api("GET", "/api/account", { token: second.body.token })).body.sessions.length, 2);
	});

	test("account: profile, provider settings, sessions", async () => {
		const user: User = await h.onboard("account@example.com", "Account");
		const other = await h.session(user.id);

		const account = await h.api("GET", "/api/account", { token: user.token });
		assert.equal(account.body.user.name, "Account");
		assert.equal(account.body.sessions.length, 2);
		assert.equal(account.body.securityUrl, `${provider.issuer}/settings`);
		assert.equal(account.body.passkeys, undefined);

		assert.equal((await h.api("PATCH", "/api/account", { token: user.token, body: { name: "Nuovo nome", locale: "it" } })).status, 200);
		assert.equal((await h.api("PATCH", "/api/account", { token: user.token, body: { locale: "de" } })).status, 400);
		assert.equal((await h.api("PATCH", "/api/account", { token: user.token, body: { name: "x", extra: 1 } })).status, 400);
		const session = await h.api("GET", "/api/auth/session", { token: user.token });
		assert.equal(session.body.user.locale, "it");
		assert.equal(session.body.user.name, "Nuovo nome");
		// The routes of the local login and of the push notifications are gone
		for (const path of ["/api/auth/login", "/api/account/password", "/api/account/passkeys/options", "/api/account/totp/start", "/api/account/recovery-codes",
			"/api/account/push-tokens"]) {
			assert.equal((await h.api("POST", path, { token: user.token, body: {} })).status, 404, path);
		}

		const third = await h.session(user.id);
		const list = (await h.api("GET", "/api/account", { token: user.token })).body.sessions as { id: string; current: boolean }[];
		const target = list.find(item => !item.current)!;
		assert.equal((await h.api("DELETE", `/api/account/sessions/${target.id}`, { token: user.token })).status, 200);
		assert.equal((await h.api("DELETE", `/api/account/sessions/${target.id}`, { token: user.token })).status, 404);
		assert.equal((await h.api("DELETE", "/api/account/sessions/xyz", { token: user.token })).status, 400);
		assert.equal((await h.api("POST", "/api/account/sessions/revoke-others", { token: user.token })).status, 200);
		assert.equal((await h.api("GET", "/api/account", { token: third })).status, 401);
		assert.equal((await h.api("GET", "/api/account", { token: other })).status, 401);
		assert.equal((await h.api("GET", "/api/account", { token: user.token })).body.sessions.length, 1);
	});

	test("administration: groups, immediate block, users", async () => {
		const admin = await h.onboard("boss@example.com", "Boss", true);
		const user = await h.onboard("mario@example.com", "Mario");
		assert.equal((await h.api("GET", "/api/admin/users", { token: user.token })).status, 403);
		assert.deepEqual((await h.api("GET", "/api/admin/access", { token: admin.token })).body,
			{ usersUrl: null, accessGroup: "car-tracking", adminGroup: "car-tracking-admin", reauthDays: 30 });

		const users = (await h.api("GET", "/api/admin/users", { token: admin.token })).body as { email: string; identityCheckedAt: string }[];
		const mario = users.find(item => item.email === "mario@example.com")!;
		assert.ok(mario.identityCheckedAt);
		assert.equal((await h.api("GET", "/api/admin/backup", { token: user.token })).status, 403);
		assert.deepEqual((await h.api("GET", "/api/admin/backup", { token: admin.token })).body,
			{ configured: false, lastBackup: null, stale: true, check: null, checkStale: false });
		// Invites and access resets are gone; the role follows the groups
		assert.equal((await h.api("POST", "/api/admin/invites", { token: admin.token, body: { email: "x@example.com", name: "X" } })).status, 404);
		assert.equal((await h.api("PATCH", `/api/admin/users/${user.id}`, { token: admin.token, body: { isAdmin: true } })).status, 400);

		assert.equal((await h.api("PATCH", `/api/admin/users/${admin.id}`, { token: admin.token, body: { disabled: true } })).body.error, "self");
		assert.equal((await h.api("PATCH", "/api/admin/users/999999", { token: admin.token, body: { disabled: true } })).status, 404);
		const live = await h.live(user.token);
		const stolen = await h.session(admin.id, "app", 16 * 60e3);
		assert.equal((await h.api("PATCH", `/api/admin/users/${user.id}`, { token: stolen, body: { disabled: true } })).body.error, "step_up_required");
		assert.equal((await h.api("PATCH", `/api/admin/users/${user.id}`, { token: admin.token, body: { disabled: true } })).status, 200);
		await new Promise(resolve => setTimeout(resolve, 100));
		assert.equal(live.closed?.code, 4001);
		assert.equal((await h.api("GET", "/api/devices", { token: user.token })).status, 401);
		assert.equal((await h.oidcLogin(provider, { sub: "sub-mario@example.com", email: "mario@example.com", groups: ["car-tracking"] })).error, "disabled");
		assert.equal((await h.api("PATCH", `/api/admin/users/${user.id}`, { token: admin.token, body: { disabled: false } })).status, 200);

		const events = await h.api("GET", `/api/admin/users/${user.id}/events`, { token: admin.token });
		assert.ok(events.body.some((event: { event: string }) => event.event === "login_disabled"));
		assert.equal((await h.api("DELETE", `/api/admin/users/${admin.id}`, { token: admin.token })).body.error, "self");
		// Deleting an account and its history: a recent login, as for the own account
		const oldAdmin = await h.session(admin.id, "app", 16 * 60e3);
		assert.equal((await h.api("DELETE", `/api/admin/users/${user.id}`, { token: oldAdmin })).body.error, "step_up_required");
		assert.equal((await h.api("DELETE", `/api/admin/users/${user.id}`, { token: admin.token })).status, 200);
		assert.equal((await h.api("DELETE", `/api/admin/users/${user.id}`, { token: admin.token })).status, 404);
	});
});
