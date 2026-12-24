import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { logAuthEvent } from "../context.ts";
import type { Context } from "../context.ts";
import { forbidden, notFound, parse } from "../http/errors.ts";
import { requireRecentLogin } from "../http/session.ts";
import { deleteUser } from "../services/accounts.ts";
import { backupState } from "../services/backups.ts";
import { LOG_KINDS } from "../services/platform-log.ts";

// Administration: users, platform log, backups. There is no public registration: the users
// are created by the administrator in lldap and put in the group of the service; their
// account here is created at the first login. The role follows the admin group, read at
// every login. Blocking an account here ends its sessions at once. The role is checked for
// every route under /api/admin (also in routes/firmware.ts) by registerAuth (http/session.ts).

const idParams = z.strictObject({ id: z.coerce.number().int().positive().max(2 ** 31 - 1) });

export function registerAdminRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql } = ctx;

	app.get("/api/admin/backup", async () => backupState(ctx.config.BACKUP_DIR));

	/**
	 * Platform log of the last days, by kind: entries grouped by source and message, the
	 * most frequent first, with times, durations and the details of the latest one
	 */
	app.get("/api/admin/logs", async (request) => {
		const query = parse(z.strictObject({
			kind: z.enum(LOG_KINDS),
			days: z.coerce.number().int().min(1).max(ctx.config.LOG_RETENTION_DAYS).default(7)
		}), request.query);
		const groups = await sql`
			SELECT source, message, sum(count)::int AS count, min(time) AS first, max(time) AS last,
				max(coalesce((details ->> 'maxMs')::float, duration_ms)) AS "maxMs",
				sum((details ->> 'calls')::int)::int AS calls,
				round((sum(coalesce((details ->> 'avgMs')::float, duration_ms) * count) / nullif(sum(count) FILTER (WHERE duration_ms IS NOT NULL), 0))::numeric)::float AS "avgMs",
				(array_agg(details ORDER BY time DESC))[1] AS details
			FROM platform_log
			WHERE kind = ${query.kind} AND time > now() - make_interval(days => ${query.days})
			GROUP BY source, message ORDER BY sum(count) DESC, max(time) DESC LIMIT 100`;
		return {
			retentionDays: ctx.config.LOG_RETENTION_DAYS,
			slowRequestMs: ctx.config.LOG_SLOW_REQUEST_MS,
			slowQueryMs: ctx.config.LOG_SLOW_QUERY_MS,
			slowQueries: ctx.platformLog.slowQueriesAvailable === true,
			groups
		};
	});

	/** Where users and groups are managed */
	app.get("/api/admin/access", async () => ({
		usersUrl: ctx.config.USERS_ADMIN_URL || null,
		accessGroup: ctx.config.OIDC_ACCESS_GROUP,
		adminGroup: ctx.config.OIDC_ADMIN_GROUP,
		reauthDays: ctx.config.OIDC_REAUTH_DAYS
	}));

	app.get("/api/admin/users", async () => {
		return sql`
			SELECT u.id, u.email, u.name, u.is_admin AS "isAdmin", u.disabled, u.created_at AS "createdAt",
				u.identity_checked_at AS "identityCheckedAt",
				(SELECT count(*)::int FROM device_users du WHERE du.user_id = u.id) AS devices,
				(SELECT max(created_at) FROM auth_events e WHERE e.user_id = u.id AND e.event = 'login') AS "lastLoginAt"
			FROM users u ORDER BY u.name`;
	});

	app.patch("/api/admin/users/:id", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({ disabled: z.boolean() }), request.body);
		if (id === request.auth!.user.id) throw forbidden("You can't change your own account here", "self");
		const [user] = await sql`SELECT 1 FROM users WHERE id = ${id}`;
		if (!user) throw notFound();
		// Blocking someone silences the alarms of their cars
		if (body.disabled) requireRecentLogin(request);
		await sql`UPDATE users SET disabled = ${body.disabled} WHERE id = ${id}`;
		if (body.disabled) {
			// Blocked at once: sessions, realtime channel; the next login is refused too
			await ctx.sessions.destroyAll(id);
			ctx.hub.disconnectUser(id);
		}
		await logAuthEvent(ctx, "user_updated", { userId: id, ip: request.ip });
		return { ok: true };
	});

	app.delete("/api/admin/users/:id", async (request) => {
		const { id } = parse(idParams, request.params);
		if (id === request.auth!.user.id) throw forbidden("You can't delete your own account", "self");
		const [user] = await sql`SELECT 1 FROM users WHERE id = ${id}`;
		if (!user) throw notFound();
		requireRecentLogin(request);
		await deleteUser(ctx, id);
		return { ok: true };
	});

	app.get("/api/admin/users/:id/events", async (request) => {
		const { id } = parse(idParams, request.params);
		return sql`
			SELECT event, host(ip) AS ip, user_agent AS "userAgent", created_at AS "createdAt"
			FROM auth_events WHERE user_id = ${id} ORDER BY created_at DESC LIMIT 100`;
	});
}
