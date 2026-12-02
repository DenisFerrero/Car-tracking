import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { logAuthEvent } from "../context.ts";
import type { Context } from "../context.ts";
import { ApiError, badRequest, forbidden, notFound, parse } from "../http/errors.ts";
import { RECENT_AUTH } from "../http/session.ts";
import { LOCALES } from "../i18n.ts";
import { deleteUser } from "../services/accounts.ts";

// Account of the logged user: profile, sessions, push tokens, export and deletion of the
// data. Password, passkeys and second factor are managed at the login provider (Authelia).
// Deleting the account needs a recent login at the provider.

/** Positions in the export: per device, the most recent ones */
const EXPORT_POSITIONS = 200000;

export function registerAccountRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql } = ctx;
	const STRICT = { rateLimit: { max: ctx.config.AUTH_RATE_LIMIT, timeWindow: "1 minute" } };

	/** Session opened by a login at the provider a few minutes ago (the app logs in again) */
	function requireRecentLogin (request: FastifyRequest): void {
		if (Date.now() - request.auth!.authenticatedAt.getTime() >= RECENT_AUTH) {
			throw new ApiError(401, "step_up_required", "Log in again to confirm");
		}
	}

	app.get("/api/account", async (request) => {
		const userId = request.auth!.user.id;
		const sessions = await sql`
			SELECT encode(token_hash, 'hex') AS id, client, user_agent, host(ip) AS ip, created_at, last_seen_at,
				token_hash = ${request.auth!.tokenHash} AS current
			FROM sessions WHERE user_id = ${userId} AND stage = 'full' AND expires_at > now() ORDER BY last_seen_at DESC`;
		const [preferences] = await sql<{ monthly_summary: boolean; admin_alerts: boolean }[]>`
			SELECT monthly_summary, admin_alerts FROM users WHERE id = ${userId}`;
		return {
			user: request.auth!.user,
			sessions,
			// Password, passkeys and sessions of the login provider
			securityUrl: `${ctx.config.OIDC_ISSUER}/settings`,
			monthlySummary: preferences!.monthly_summary,
			// Administrators: errors never seen before as notifications
			adminAlerts: request.auth!.user.isAdmin ? preferences!.admin_alerts : null,
			pushEnabled: ctx.notifier.pushEnabled
		};
	});

	/**
	 * Copy of the personal data (GDPR, art. 15 and 20): profile, access history, friends,
	 * devices owned with their positions, areas, notifications, costs, refuels, parkings, links, dashboards. No secrets (password hash,
	 * passkeys, TOTP, tokens), no data of other users besides the names of the friends.
	 */
	app.get("/api/account/export", { config: STRICT }, async (request, reply) => {
		const userId = request.auth!.user.id;
		const [profile] = await sql`
			SELECT id, email, name, locale, is_admin AS "isAdmin", monthly_summary AS "monthlySummary", created_at AS "createdAt" FROM users WHERE id = ${userId}`;
		const devices = await sql<{ id: number }[]>`
			SELECT d.id, d.kind, d.imei, d.name, d.color, d.manufacturer, d.model, d.firmware, d.registered_at AS "registeredAt",
				d.last_seen_at AS "lastSeenAt", du.role, du.expires_at AS "shareExpiresAt"
			FROM device_users du JOIN devices d ON d.id = du.device_id WHERE du.user_id = ${userId} ORDER BY d.id`;
		const owned = (devices as unknown as { id: number; role: string }[]).filter(device => device.role === "owner").map(device => device.id);
		const [events, friends, areas, notifications, settings, positions, dailyStats, tripLog, maintenance, maintenanceLog, vehicles, vehicleRates, refuels, extraData, dashboards, parkings, liveLinks] = await Promise.all([
			sql`SELECT event, host(ip) AS ip, user_agent AS "userAgent", created_at AS "createdAt" FROM auth_events WHERE user_id = ${userId} ORDER BY created_at`,
			sql`SELECT u.name, f.created_at AS since FROM friendships f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ${userId} ORDER BY u.name`,
			sql`SELECT device_id AS "deviceId", name, lat, lon, radius, polygon, schedule, created_at AS "createdAt" FROM geofences WHERE user_id = ${userId} ORDER BY id`,
			sql`SELECT device_id AS "deviceId", kind, data, created_at AS "createdAt" FROM notifications WHERE user_id = ${userId} ORDER BY created_at`,
			sql`SELECT device_id AS "deviceId", kinds FROM notification_settings WHERE user_id = ${userId}`,
			owned.length === 0 ? [] : sql`
				SELECT device_id AS "deviceId", time, lat, lon, altitude, speed, accuracy, satellites, signal, voltage, temperature,
					pressure, status, stale, events
				FROM unnest(${owned}::int[]) d (id) CROSS JOIN LATERAL (
					SELECT * FROM positions WHERE device_id = d.id ORDER BY time DESC LIMIT ${EXPORT_POSITIONS}) p
				ORDER BY device_id, time`,
			sql`SELECT * FROM daily_stats WHERE device_id = ANY (${owned}) ORDER BY device_id, day`,
			sql`SELECT * FROM trip_tags WHERE device_id = ANY (${owned}) ORDER BY device_id, start`,
			sql`SELECT * FROM maintenance WHERE device_id = ANY (${owned}) ORDER BY device_id, id`,
			sql`SELECT * FROM maintenance_log WHERE device_id = ANY (${owned}) ORDER BY device_id, done_on`,
			sql`
				SELECT id AS "deviceId", vehicle_model AS model, fuel_unit AS "fuelUnit", fuel_type AS "fuelType",
					fuel_price_auto AS "fuelPriceAuto", rates_from_refuels AS "ratesFromRefuels", auto_update AS "autoUpdate"
				FROM devices WHERE id = ANY (${owned}) ORDER BY id`,
			sql`
				SELECT device_id AS "deviceId", kind, to_char(valid_from, 'YYYY-MM-DD') AS "validFrom", value, source
				FROM vehicle_rates WHERE device_id = ANY (${owned}) ORDER BY device_id, kind, valid_from`,
			sql`
				SELECT device_id AS "deviceId", to_char(day, 'YYYY-MM-DD') AS day, litres, cost, odometer_km AS "odometerKm",
					full_tank AS full, place, note
				FROM refuels WHERE device_id = ANY (${owned}) ORDER BY device_id, day, id`,
			sql`SELECT device_id AS "deviceId", time, data FROM device_extra WHERE device_id = ANY (${owned}) ORDER BY device_id, time`,
			sql`SELECT name, layout, is_current AS "current", created_at AS "createdAt", updated_at AS "updatedAt" FROM dashboards WHERE user_id = ${userId} ORDER BY id`,
			sql`
				SELECT device_id AS "deviceId", lat, lon, started_at AS "startedAt", expires_at AS "expiresAt", note, ended_at AS "endedAt"
				FROM parkings WHERE user_id = ${userId} ORDER BY started_at`,
			sql`
				SELECT device_id AS "deviceId", label, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt",
					last_viewed_at AS "lastViewedAt"
				FROM live_links WHERE user_id = ${userId} ORDER BY created_at`
		]);
		const day = new Date().toISOString().slice(0, 10);
		reply.header("content-disposition", `attachment; filename="car-tracking-${day}.json"`);
		return {
			exportedAt: new Date(), profile, authEvents: events, friends, devices, areas, notifications, notificationSettings: settings, positions,
			dailyStats, tripLog, maintenance, maintenanceLog, vehicles, vehicleRates, refuels, extraData, dashboards, parkings, liveLinks
		};
	});

	/**
	 * Deletes the account: devices owned (trackers released, phones and all the positions
	 * deleted), shares, friends, areas, sessions. The email confirms the intention. The user
	 * stays at the provider (lldap): while in the group, a new login creates an empty account.
	 */
	app.delete("/api/account", { config: STRICT }, async (request) => {
		const body = parse(z.strictObject({ email: z.string().max(320) }), request.body);
		const user = request.auth!.user;
		if (body.email.trim().toLowerCase() !== user.email.toLowerCase()) throw badRequest("The email doesn't match", "email_mismatch");
		requireRecentLogin(request);
		if (user.isAdmin) {
			const [admins] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM users WHERE is_admin AND NOT disabled`;
			if (admins!.count <= 1) throw badRequest("The last administrator can't delete the account", "last_admin");
		}
		await logAuthEvent(ctx, "account_deleted", { ip: request.ip, userAgent: request.headers["user-agent"] });
		await deleteUser(ctx, user.id);
		return { ok: true };
	});

	/** Name, language (detected by the app at the first login, then chosen by the user), summary of the month, alerts of the administrators */
	app.patch("/api/account", async (request) => {
		const body = parse(z.strictObject({
			name: z.string().trim().min(1).max(80).optional(),
			locale: z.enum(LOCALES).optional(),
			monthlySummary: z.boolean().optional(),
			adminAlerts: z.boolean().optional()
		}), request.body);
		const userId = request.auth!.user.id;
		if (body.name !== undefined) await sql`UPDATE users SET name = ${body.name} WHERE id = ${userId}`;
		if (body.locale !== undefined) await sql`UPDATE users SET locale = ${body.locale} WHERE id = ${userId}`;
		if (body.monthlySummary !== undefined) await sql`UPDATE users SET monthly_summary = ${body.monthlySummary} WHERE id = ${userId}`;
		if (body.adminAlerts !== undefined) {
			if (!request.auth!.user.isAdmin) throw forbidden("Only for the administrators");
			await sql`UPDATE users SET admin_alerts = ${body.adminAlerts} WHERE id = ${userId}`;
		}
		return { ok: true };
	});

	// --- Sessions
	app.delete("/api/account/sessions/:id", async (request) => {
		const { id } = parse(z.strictObject({ id: z.string().regex(/^[0-9a-f]{64}$/) }), request.params);
		const deleted = await sql`DELETE FROM sessions WHERE token_hash = ${Buffer.from(id, "hex")} AND user_id = ${request.auth!.user.id}`;
		if (deleted.count !== 1) throw notFound();
		return { ok: true };
	});

	app.post("/api/account/sessions/revoke-others", async (request) => {
		await ctx.sessions.destroyAll(request.auth!.user.id, request.auth!.tokenHash);
		return { ok: true };
	});

	// --- Push notifications (Android app)
	app.post("/api/account/push-tokens", async (request) => {
		const body = parse(z.strictObject({ token: z.string().min(20).max(4096) }), request.body);
		await sql`
			INSERT INTO push_tokens (token, user_id, session_hash) VALUES (${body.token}, ${request.auth!.user.id}, ${request.auth!.tokenHash})
			ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id, session_hash = excluded.session_hash, created_at = now()`;
		return { ok: true };
	});
}
