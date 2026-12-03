import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../config.ts";
import type { Sql } from "../db.ts";
import { hashToken, randomToken } from "../auth/secrets.ts";
import { ApiError, forbidden, unauthorized } from "./errors.ts";

// Sessions: opaque random tokens, stored hashed, created after a login with OpenID Connect
// (routes/auth.ts). The browser keeps the token in an HttpOnly cookie (not readable by
// scripts), the Android app in the encrypted storage and sends it as a bearer token.
// A session ends when the last login at the provider is older than OIDC_REAUTH_DAYS.

// The stages 'mfa_pending' and 'enroll' of the old local login are no longer created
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

/**
 * A stolen session (a phone left unlocked, a token copied) can't turn off the protection of
 * the car or hand out its position: the app logs in again at the provider ("fresh") and repeats
 */
export function requireRecentLogin (request: FastifyRequest): void {
	if (Date.now() - request.auth!.authenticatedAt.getTime() >= RECENT_AUTH) {
		throw new ApiError(401, "step_up_required", "Log in again to confirm");
	}
}

interface SessionRow {
	user_id: number;
	email: string;
	name: string;
	is_admin: boolean;
	locale: string | null;
	disabled: boolean;
	stage: string;
	client: Client;
	created_at: Date;
	last_seen_at: Date;
	authenticated_at: Date;
	expires_at: Date;
	identity_checked_at: Date | null;
}

export class Sessions {
	readonly #sql: Sql;
	readonly #config: Config;

	constructor (sql: Sql, config: Config) {
		this.#sql = sql;
		this.#config = config;
	}

	async create (request: FastifyRequest, reply: FastifyReply, userId: number, client: Client): Promise<string> {
		const token = randomToken();
		const expires = new Date(Date.now() + LIFETIME[client].idle);
		await this.#sql`
			INSERT INTO sessions (token_hash, user_id, client, stage, user_agent, ip, expires_at)
			VALUES (${hashToken(token)}, ${userId}, ${client}, 'full', ${(request.headers["user-agent"] ?? "").slice(0, 300)}, ${request.ip}, ${expires})`;
		if (client === "web") this.#setCookie(reply, token, expires);
		return token;
	}

	async destroy (request: FastifyRequest, reply: FastifyReply): Promise<void> {
		if (request.auth) await this.#sql`DELETE FROM sessions WHERE token_hash = ${request.auth.tokenHash}`;
		reply.clearCookie(COOKIE, { path: "/" });
	}

	async destroyAll (userId: number, except?: Buffer): Promise<void> {
		if (except) await this.#sql`DELETE FROM sessions WHERE user_id = ${userId} AND token_hash <> ${except}`;
		else await this.#sql`DELETE FROM sessions WHERE user_id = ${userId}`;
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
			SELECT s.user_id, u.email, u.name, u.is_admin, u.locale, u.disabled, s.stage, s.client, s.created_at,
				s.last_seen_at, s.authenticated_at, s.expires_at, u.identity_checked_at
			FROM sessions s JOIN users u ON u.id = s.user_id
			WHERE s.token_hash = ${tokenHash}`;
		const now = Date.now();
		// Sessions of the old local login (other stages, no login at the provider yet) end too
		const reauth = this.#config.OIDC_REAUTH_DAYS * 86400e3;
		if (!row || row.disabled || row.expires_at.getTime() <= now || row.stage !== "full" ||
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
 * Authentication of every /api route according to config.auth. Cookie sessions must come
 * from the platform origin on the state changing requests (CSRF): the browsers always send
 * Origin on POST / PUT / PATCH / DELETE.
 */
export function registerAuth (app: FastifyInstance, sessions: Sessions, config: Config): void {
	app.decorateRequest("auth", null);

	app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		// Web app files and the tracker endpoint have no session
		if (!request.url.startsWith("/api/")) return;
		const required = request.routeOptions.config.auth ?? "full";
		const viaCookie = Sessions.tokenOf(request)?.viaCookie ?? false;
		if (viaCookie && !SAFE_METHODS.has(request.method)) {
			const origin = request.headers.origin;
			if (origin !== config.PUBLIC_URL) throw forbidden("Invalid request origin", "bad_origin");
		}

		request.auth = await sessions.resolve(request, reply);
		if (required === "none") return;
		if (!request.auth) throw unauthorized();
	});
}

export function requireAdmin (request: FastifyRequest): void {
	if (!request.auth?.user.isAdmin) throw forbidden();
}
