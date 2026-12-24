import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { logAuthEvent } from "../context.ts";
import type { Context } from "../context.ts";
import { parse, unauthorized } from "../http/errors.ts";
import { OidcError } from "../auth/oidc.ts";
import type { OidcIdentity } from "../auth/oidc.ts";
import { hashToken, pkceChallenge, randomToken, sameSecret } from "../auth/secrets.ts";
import { shortAgent } from "../services/notifier.ts";

// Login with OpenID Connect (Authelia). The backend is the client of the provider and then
// issues its own sessions (http/session.ts):
//   1. GET  /api/auth/oidc/start     the app opens it (same tab on the web, Custom Tab on
//                                    Android) with the challenge of a verifier it keeps
//   2. GET  /api/auth/oidc/callback  the provider comes back with the code: tokens checked,
//                                    groups read, account found or created, then the app
//                                    gets only a one-time code (2 minutes) in the address
//   3. POST /api/auth/oidc/exchange  code + verifier of the app -> session
// No token of the provider reaches the app; a code stolen from the address (another
// Android app on the same scheme) is useless without the verifier of the app.

/** Address of the Android app for the return (flutter_web_auth_2, intent filter of the app) */
export const APP_RETURN = "cartracking://auth";
const LOGIN_LIFETIME = 10 * 60e3;
const EXCHANGE_LIFETIME = 2 * 60e3;
// A fresh login must be newer than the request, a few seconds of clock difference allowed
const FRESH_TOLERANCE = 30e3;

type LoginError = "unauthorized" | "disabled" | "expired" | "unavailable" | "failed";

const base64url = (min: number, max: number) => z.string().min(min).max(max).regex(/^[A-Za-z0-9_-]+$/);
const client = z.enum(["web", "app"]);
// Route of the web app (hash routing): no scheme, no host, no "//"
const returnPath = z.string().max(300).regex(/^\/(?!\/)[A-Za-z0-9\-._~/%?=&+:@!,;]*$/);

interface LoginRow {
	id: number;
	nonce: string;
	code_verifier: string;
	target: "web" | "app";
	return_path: string;
	fresh: boolean;
	created_at: Date;
}

interface UserRow {
	id: number;
	email: string;
	disabled: boolean;
	oidc_subject: string | null;
}

function meta (request: FastifyRequest) {
	return { ip: request.ip, userAgent: request.headers["user-agent"] };
}

export function registerAuthRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql, config } = ctx;
	// Strict limits on the endpoints that verify secrets, per client address
	const STRICT = { rateLimit: { max: config.AUTH_RATE_LIMIT, timeWindow: "1 minute" } };
	const log = ctx.log.child({ component: "login" });

	/** Back to the app with the one-time code or the reason of the failure */
	function back (reply: FastifyReply, target: "web" | "app", returnTo: string, result: { code: string } | { error: LoginError }) {
		const query = "code" in result ? `login_code=${result.code}` : `login_error=${result.error}`;
		if (target === "app") return reply.redirect(`${APP_RETURN}?${query}`, 303);
		// Before the fragment: the web app routes with the hash and removes the parameter
		return reply.redirect(`${config.PUBLIC_URL}/?${query}#${returnTo}`, 303);
	}

	app.get("/api/auth/oidc/start", { config: { auth: "none", ...STRICT } }, async (request, reply) => {
		const query = parse(z.strictObject({
			target: client.default("web"),
			return: returnPath.default("/"),
			challenge: base64url(43, 43),
			fresh: z.enum(["0", "1"]).default("0")
		}), request.query);
		const state = randomToken();
		const nonce = randomToken();
		const verifier = randomToken();
		const fresh = query.fresh === "1";
		await sql`DELETE FROM oidc_logins WHERE expires_at < now() - interval '1 day'`;
		await sql`
			INSERT INTO oidc_logins (state_hash, nonce, code_verifier, app_challenge, target, return_path, fresh, expires_at)
			VALUES (${hashToken(state)}, ${nonce}, ${verifier}, ${query.challenge}, ${query.target}, ${query.return}, ${fresh},
				${new Date(Date.now() + LOGIN_LIFETIME)})`;
		try {
			return reply.redirect(await ctx.oidc.authorizationUrl({ state, nonce, challenge: pkceChallenge(verifier), fresh }), 303);
		} catch (error) {
			log.warn({ err: error }, "Login provider unavailable");
			return back(reply, query.target, query.return, { error: "unavailable" });
		}
	});

	app.get("/api/auth/oidc/callback", { config: { auth: "none", ...STRICT } }, async (request, reply) => {
		// Parameters of the authorization response (RFC 6749, RFC 9207)
		const query = parse(z.strictObject({
			state: z.string().max(200).optional(),
			code: z.string().min(1).max(2000).optional(),
			iss: z.string().max(500).optional(),
			scope: z.string().max(1000).optional(),
			error: z.string().max(200).optional(),
			error_description: z.string().max(2000).optional(),
			error_uri: z.string().max(2000).optional()
		}), request.query);
		const stateHash = query.state ? hashToken(query.state) : null;
		const [login] = stateHash ? await sql<LoginRow[]>`
			SELECT id, nonce, code_verifier, target, return_path, fresh, created_at FROM oidc_logins WHERE state_hash = ${stateHash}` : [];
		// Unknown request: nothing tells where the user came from, the web app shows the error
		if (!login) return back(reply, "web", "/", { error: "expired" });
		const fail = (error: LoginError) => back(reply, login.target, login.return_path, { error });

		// Each request is completed once, within its lifetime
		const claimed = await sql`
			UPDATE oidc_logins SET completed_at = now() WHERE id = ${login.id} AND completed_at IS NULL AND expires_at > now()`;
		if (claimed.count !== 1) return fail("expired");
		if (query.error) {
			// Authelia refuses the users outside the group of the service with access_denied
			if (query.error !== "access_denied") log.warn({ error: query.error }, "Login refused by the provider");
			return fail(query.error === "access_denied" ? "unauthorized" : "failed");
		}
		if (!query.code || (query.iss !== undefined && query.iss.replace(/\/+$/, "") !== ctx.oidc.issuer)) return fail("failed");

		let identity: OidcIdentity;
		try {
			identity = await ctx.oidc.redeem(query.code, login.code_verifier, login.nonce);
		} catch (error) {
			if (!(error instanceof OidcError)) throw error;
			log.warn({ reason: error.message }, "Login failed at the provider");
			return fail(error.kind);
		}
		if (login.fresh && (identity.authTime === null || identity.authTime * 1000 < login.created_at.getTime() - FRESH_TOLERANCE)) {
			log.warn("The provider didn't authenticate the user again");
			return fail("failed");
		}

		const email = z.email().max(254).safeParse(identity.email?.trim().toLowerCase());
		if (!identity.groups.includes(config.OIDC_ACCESS_GROUP) || !email.success) {
			await logAuthEvent(ctx, email.success ? "login_denied" : "login_no_email", { email: email.data, ...meta(request) });
			return fail(email.success ? "unauthorized" : "failed");
		}
		const user = await linkAccount(ctx, identity, email.data, request);
		if (!user) return fail("failed");
		if (user.disabled) {
			await logAuthEvent(ctx, "login_disabled", { userId: user.id, ...meta(request) });
			return fail("disabled");
		}

		// Role from the groups at every login; email and subject from the provider
		await sql`
			UPDATE users SET is_admin = ${identity.groups.includes(config.OIDC_ADMIN_GROUP)}, email = ${email.data},
				oidc_subject = ${identity.subject}, identity_checked_at = now()
			WHERE id = ${user.id}`;
		const code = randomToken();
		// When the user really authenticated at the provider: a silent login (the provider
		// remembered the user) keeps the time of that older authentication, never now
		const authenticatedAt = identity.authTime === null ? null : new Date(Math.min(identity.authTime * 1000, Date.now()));
		await sql`
			UPDATE oidc_logins SET user_id = ${user.id}, exchange_code_hash = ${hashToken(code)},
				exchange_expires_at = ${new Date(Date.now() + EXCHANGE_LIFETIME)}, authenticated_at = ${authenticatedAt}
			WHERE id = ${login.id}`;
		await logAuthEvent(ctx, "login", { userId: user.id, ...meta(request) });
		return back(reply, login.target, login.return_path, { code });
	});

	app.post("/api/auth/oidc/exchange", { config: { auth: "none", ...STRICT } }, async (request, reply) => {
		const body = parse(z.strictObject({ code: base64url(20, 100), verifier: base64url(43, 128), client }), request.body);
		const [login] = await sql<{ user_id: number; app_challenge: string; target: string; authenticated_at: Date | null }[]>`
			UPDATE oidc_logins SET exchanged_at = now()
			WHERE exchange_code_hash = ${hashToken(body.code)} AND exchanged_at IS NULL AND exchange_expires_at > now()
			RETURNING user_id, app_challenge, target, authenticated_at`;
		if (!login || login.target !== body.client || !sameSecret(pkceChallenge(body.verifier), login.app_challenge)) {
			throw unauthorized("Invalid or expired login", "invalid_login");
		}
		const [user] = await sql<{ disabled: boolean }[]>`SELECT disabled FROM users WHERE id = ${login.user_id}`;
		if (!user || user.disabled) throw unauthorized("Invalid or expired login", "invalid_login");
		// Login again from a session of the same user (confirmation of a sensitive action, end of
		// the 30 days): the new session takes its place
		const previous = request.auth?.user.id === login.user_id ? request.auth.tokenHash : null;
		const [others] = await sql<{ count: number }[]>`
			SELECT count(*)::int AS count FROM sessions
			WHERE user_id = ${login.user_id} AND expires_at > now() AND token_hash IS DISTINCT FROM ${previous}`;
		// Without auth_time from the provider the sensitive actions ask for a fresh login
		const token = await ctx.sessions.create(request, reply, login.user_id, body.client, login.authenticated_at ?? new Date(0), previous);
		// Someone else with the password and the second factor would show up here
		if (!previous && others!.count > 0) await ctx.notifier.notifyLogin(login.user_id, body.client, shortAgent(request.headers["user-agent"]));
		// The app keeps the token, the browser has the cookie
		return { stage: "full", ...(body.client === "app" ? { token } : {}) };
	});

	app.get("/api/auth/session", { config: { auth: "none" } }, async (request) => {
		if (!request.auth) return { stage: null };
		return { stage: request.auth.stage, user: request.auth.user };
	});

	app.post("/api/auth/logout", { config: { auth: "none" } }, async (request, reply) => {
		if (request.auth) await logAuthEvent(ctx, "logout", { userId: request.auth.user.id, ...meta(request) });
		await ctx.sessions.destroy(request, reply);
		return { ok: true };
	});
}

/** Within the last day of OIDC_RELINK_UNTIL, in UTC (empty: never) */
export function relinkAllowed (until: string, now = Date.now()): boolean {
	return until !== "" && now < Date.parse(`${until}T00:00:00Z`) + 86400e3;
}

/**
 * Account of the identity: by subject; by email when the account has no subject yet, or until
 * OIDC_RELINK_UNTIL (Authelia database created again: new subjects for everybody); otherwise a new
 * account. null when the email belongs to another account: an address given to someone else in
 * lldap must not open the account of who had it before.
 */
async function linkAccount (ctx: Context, identity: OidcIdentity, email: string, request: FastifyRequest): Promise<UserRow | null> {
	const { sql } = ctx;
	const [bySubject] = await sql<UserRow[]>`SELECT id, email, disabled, oidc_subject FROM users WHERE oidc_subject = ${identity.subject}`;
	const [byEmail] = await sql<UserRow[]>`SELECT id, email, disabled, oidc_subject FROM users WHERE email = ${email}`;
	if (bySubject) {
		if (byEmail && byEmail.id !== bySubject.id) {
			ctx.log.child({ component: "login" }).warn({ userId: bySubject.id, other: byEmail.id }, "Email of the provider used by another account");
			return null;
		}
		return bySubject;
	}
	if (byEmail) {
		if (byEmail.oidc_subject) {
			const log = ctx.log.child({ component: "login" });
			if (!relinkAllowed(ctx.config.OIDC_RELINK_UNTIL)) {
				log.warn({ userId: byEmail.id }, "Login refused: the account of this email has another subject of the provider (OIDC_RELINK_UNTIL)");
				await logAuthEvent(ctx, "login_denied", { userId: byEmail.id, ...meta(request) });
				return null;
			}
			log.warn({ userId: byEmail.id }, "Account linked to a new subject of the provider");
		}
		await logAuthEvent(ctx, "account_linked", { userId: byEmail.id, ...meta(request) });
		return byEmail;
	}
	const name = (identity.name?.trim() || email.split("@")[0]!).slice(0, 80);
	const [created] = await sql<UserRow[]>`
		INSERT INTO users (email, name) VALUES (${email}, ${name}) ON CONFLICT (email) DO NOTHING
		RETURNING id, email, disabled, oidc_subject`;
	// Two first logins at the same time: the other one created it
	if (!created) return null;
	await logAuthEvent(ctx, "account_created", { userId: created.id, ...meta(request) });
	return created;
}
