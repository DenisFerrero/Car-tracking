import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import type { Sql } from "../db.ts";
import { hashToken, randomToken } from "../auth/secrets.ts";
import { ApiError, forbidden, unauthorized } from "./errors.ts";

// Sessions: opaque random tokens, stored hashed, created after a login with OpenID Connect
// (routes/auth.ts). The browser keeps the token in an HttpOnly cookie (not readable by
// scripts), the Android app in the encrypted storage and sends it as a bearer token.
// A session ends when the last login at the provider is older than OIDC_REAUTH_DAYS.

// A session is always complete: it starts after the login at the provider
export type Stage = "full";
export type Client = "web" | "app";

export interface AuthUser {
	id: number;
	email: string;
	name: string;
	isAdmin: boolean;
	/** it / en, null until the app detects the language of the device */
	locale: string | null;
}

export interface Auth {
	user: AuthUser;
	stage: Stage;
	client: Client;
	tokenHash: Buffer;
	authenticatedAt: Date;
}

declare module "fastify" {
	interface FastifyRequest {
		auth: Auth | null;
	}
	interface FastifyContextConfig {
		// Session required by the route: "full" (default) or "none" for public routes
		auth?: Stage | "none";
	}
}

export const COOKIE = "ct_session";

// Idle timeout (renewed with the use) and absolute lifetime
const LIFETIME = {
	web: { idle: 7 * 86400e3, max: 30 * 86400e3 },
	app: { idle: 30 * 86400e3, max: 180 * 86400e3 }
};
const RENEW_EVERY = 5 * 60e3;

// Sensitive actions (deleting the account, removing a device or its tracker, pausing the
// antitheft, sharing, public links) require a login at the provider younger than this
export const RECENT_AUTH = 15 * 60e3;

/** The user logged in at the provider in the last minutes */
export function isRecentLogin (request: FastifyRequest): boolean {
	return Date.now() - request.auth!.authenticatedAt.getTime() < RECENT_AUTH;
}

/**
 * A stolen session (a phone left unlocked, a token copied) can't turn off the protection of
 * the car or hand out its position: the app logs in again at the provider ("fresh") and repeats
 */
export function requireRecentLogin (request: FastifyRequest): void {
	if (!isRecentLogin(request)) throw new ApiError(401, "step_up_required", "Log in again to confirm");
}

interface SessionRow {
	user_id: number;
	email: string;
	name: string;
	is_admin: boolean;
	locale: string | null;
	disabled: boolean;
	client: Client;
	created_at: Date;
	last_seen_at: Date;
	authenticated_at: Date;
	expires_at: Date;
	identity_checked_at: Date | null;
}

/** What else ends with a session: its realtime connections (services/hub.ts) */
export interface SessionListener {
	sessionsEnded (tokenHashes: Buffer[]): void;
	/** Another session of the same device took its place: the device is still logged in */
	sessionReplaced (tokenHash: Buffer): void;
}

/**
 * Condition of a valid session on `s` (sessions) and `u` (users), as in Sessions.resolve: not
 * expired, account not blocked, last login at the provider within OIDC_REAUTH_DAYS. For what
 * runs without a request: realtime connections, push notifications.
 */
export function validSession (sql: Sql, reauthDays: number) {
	return sql`(s.expires_at > now() AND NOT u.disabled AND u.identity_checked_at > now() - make_interval(days => ${reauthDays}))`;
}

/** The sessions still valid among the given ones, as hex of their hash */
export async function validSessions (sql: Sql, tokenHashes: Buffer[], reauthDays: number): Promise<Set<string>> {
	if (tokenHashes.length === 0) return new Set();
	const rows = await sql<{ id: string }[]>`
		SELECT encode(s.token_hash, 'hex') AS id FROM sessions s JOIN users u ON u.id = s.user_id
		WHERE s.token_hash IN (SELECT decode(id, 'hex') FROM unnest(${tokenHashes.map(hash => hash.toString("hex"))}::text[]) id)
			AND ${validSession(sql, reauthDays)}`;
	return new Set(rows.map(row => row.id));
}

export class Sessions {
	readonly #sql: Sql;
	readonly #config: Config;
	readonly #listener: SessionListener | null;

	constructor (sql: Sql, config: Config, listener: SessionListener | null = null) {
		this.#sql = sql;
		this.#config = config;
		this.#listener = listener;
	}

	/**
	 * New session after a login. `authenticatedAt`: when the user last authenticated at the
	 * provider (auth_time), not when the session starts: a silent login reuses an older one.
	 * `previous`: the session of the same user on this device, replaced. Its push notifications
	 * go to the new one: they would end with it, and the car alarm would call no one
	 */
	async create (request: FastifyRequest, reply: FastifyReply, userId: number, client: Client, authenticatedAt: Date, previous: Buffer | null = null): Promise<string> {
		const token = randomToken();
		const tokenHash = hashToken(token);
		const expires = new Date(Date.now() + LIFETIME[client].idle);
		await this.#sql.begin(async tx => {
			await tx`
				INSERT INTO sessions (token_hash, user_id, client, user_agent, ip, expires_at, authenticated_at)
				VALUES (${tokenHash}, ${userId}, ${client}, ${(request.headers["user-agent"] ?? "").slice(0, 300)}, ${request.ip}, ${expires},
					${authenticatedAt})`;
			if (!previous) return;
			await tx`UPDATE push_targets SET session_hash = ${tokenHash} WHERE session_hash = ${previous} AND user_id = ${userId}`;
			await tx`UPDATE devices SET upload_session = ${tokenHash} WHERE upload_session = ${previous}`;
			await tx`DELETE FROM sessions WHERE token_hash = ${previous} AND user_id = ${userId}`;
		});
		if (previous) this.#listener?.sessionReplaced(previous);
		if (client === "web") this.#setCookie(reply, token, expires);
		return token;
	}

	/** Logout: the session of the request */
	async destroy (request: FastifyRequest, reply: FastifyReply): Promise<void> {
		if (request.auth) await this.destroyOne(request.auth.user.id, request.auth.tokenHash);
		reply.clearCookie(COOKIE, { path: "/" });
	}

	/** One session of a user; false when there is no such session */
	async destroyOne (userId: number, tokenHash: Buffer): Promise<boolean> {
		const deleted = await this.#sql<{ token_hash: Buffer }[]>`
			DELETE FROM sessions WHERE token_hash = ${tokenHash} AND user_id = ${userId} RETURNING token_hash`;
		await this.#ended(deleted);
		return deleted.length === 1;
	}

	/** Every session of a user, but `except` */
	async destroyAll (userId: number, except?: Buffer): Promise<void> {
		const deleted = except
			? await this.#sql<{ token_hash: Buffer }[]>`DELETE FROM sessions WHERE user_id = ${userId} AND token_hash <> ${except} RETURNING token_hash`
			: await this.#sql<{ token_hash: Buffer }[]>`DELETE FROM sessions WHERE user_id = ${userId} RETURNING token_hash`;
		await this.#ended(deleted);
	}

	/**
	 * Sessions ended by the user (or by the administrator who blocks them), not the expired ones: the
	 * upload tokens they asked for end too, a stolen session can't leave one behind
	 */
	async #ended (rows: { token_hash: Buffer }[]): Promise<void> {
		if (rows.length === 0) return;
		const hashes = rows.map(row => row.token_hash);
		this.#listener?.sessionsEnded(hashes);
		await this.#sql`
			UPDATE devices SET upload_token_hash = NULL, upload_session = NULL
			WHERE upload_session IN (SELECT decode(id, 'hex') FROM unnest(${hashes.map(hash => hash.toString("hex"))}::text[]) id)`;
	}

	#setCookie (reply: FastifyReply, token: string, expires: Date): void {
		reply.setCookie(COOKIE, token, {
			path: "/",
			httpOnly: true,
			secure: this.#config.PUBLIC_URL.startsWith("https://"),
			sameSite: "strict",
			expires
		});
	}

	/** Token of the request: bearer header (app) or cookie (browser) */
	static tokenOf (request: FastifyRequest): { token: string; viaCookie: boolean } | null {
		const header = request.headers.authorization;
		if (header?.startsWith("Bearer ")) return { token: header.slice(7).trim(), viaCookie: false };
		const cookie = request.cookies[COOKIE];
		return cookie ? { token: cookie, viaCookie: true } : null;
	}

	async resolve (request: FastifyRequest, reply: FastifyReply): Promise<Auth | null> {
		const found = Sessions.tokenOf(request);
		if (!found) return null;

		const tokenHash = hashToken(found.token);
		const [row] = await this.#sql<SessionRow[]>`
			SELECT s.user_id, u.email, u.name, u.is_admin, u.locale, u.disabled, s.client, s.created_at,
				s.last_seen_at, s.authenticated_at, s.expires_at, u.identity_checked_at
			FROM sessions s JOIN users u ON u.id = s.user_id
			WHERE s.token_hash = ${tokenHash}`;
		const now = Date.now();
		// Also without a login at the provider yet, or an older one than OIDC_REAUTH_DAYS
		const reauth = this.#config.OIDC_REAUTH_DAYS * 86400e3;
		if (!row || row.disabled || row.expires_at.getTime() <= now ||
			!row.identity_checked_at || now - row.identity_checked_at.getTime() > reauth) {
			if (found.viaCookie) reply.clearCookie(COOKIE, { path: "/" });
			return null;
		}
		// A cookie session can't be used with a bearer header and vice versa
		if ((row.client === "web") !== found.viaCookie) return null;

		if (now - row.last_seen_at.getTime() > RENEW_EVERY) {
			const lifetime = LIFETIME[row.client];
			const expires = new Date(Math.min(now + lifetime.idle, row.created_at.getTime() + lifetime.max));
			await this.#sql`UPDATE sessions SET last_seen_at = now(), expires_at = ${expires}, ip = ${request.ip} WHERE token_hash = ${tokenHash}`;
			if (row.client === "web") this.#setCookie(reply, found.token, expires);
		}

		return {
			user: { id: row.user_id, email: row.email, name: row.name, isAdmin: row.is_admin, locale: row.locale },
			stage: "full",
			client: row.client,
			tokenHash,
			authenticatedAt: row.authenticated_at
		};
	}

}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * True when the route found by the router is one of the API: `pattern` is the path the route
 * was registered with (request.routeOptions.url, undefined without a route). Never decide on
 * request.url: the router decodes the path before matching (`/%61pi/admin/users` reaches
 * /api/admin/users), a check on the raw address would be skipped.
 */
export function isApiRoute (pattern: string | undefined): pattern is string {
	return pattern?.startsWith("/api/") ?? false;
}

export function isAdminRoute (pattern: string | undefined): boolean {
	return pattern?.startsWith("/api/admin/") ?? false;
}

/**
 * Authentication of every /api route according to config.auth, and the administrator role on
 * every /api/admin route: both decided on the route found by the router, never on the address
 * of the request. Cookie sessions must come from the platform origin on the state changing
 * requests (CSRF): the browsers always send Origin on POST / PUT / PATCH / DELETE.
 */
export function registerAuth (app: FastifyInstance, sessions: Sessions, config: Config): void {
	app.decorateRequest("auth", null);

	// Second line for the administration: every route registered under /api/admin, in any file,
	// gets the check of the role in its own hooks and can't be public
	app.addHook("onRoute", (route) => {
		if (!isAdminRoute(route.url)) return;
		if (route.config?.auth === "none") throw new Error(`Administration route ${route.url} can't be public`);
		route.onRequest = [route.onRequest ?? [], async (request: FastifyRequest) => requireAdmin(request)].flat();
	});

	app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		// Web app files, the tracker endpoint, the health check and the paths without a route
		// (answered 404, nothing behind them) have no session
		const route = request.routeOptions.url;
		if (!isApiRoute(route)) return;
		const required = request.routeOptions.config.auth ?? "full";
		const viaCookie = Sessions.tokenOf(request)?.viaCookie ?? false;
		if (viaCookie && !SAFE_METHODS.has(request.method)) {
			const origin = request.headers.origin;
			if (origin !== config.PUBLIC_URL) throw forbidden("Invalid request origin", "bad_origin");
		}

		request.auth = await sessions.resolve(request, reply);
		if (required === "none") return;
		if (!request.auth) throw unauthorized();
		if (isAdminRoute(route)) requireAdmin(request);
	});
}

export function requireAdmin (request: FastifyRequest): void {
	if (!request.auth?.user.isAdmin) throw forbidden();
}
