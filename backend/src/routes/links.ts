import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { lockCount } from "../db.ts";
import { hashToken, randomToken } from "../auth/secrets.ts";
import { badRequest, notFound, parse } from "../http/errors.ts";
import { requireRecentLogin } from "../http/session.ts";
import { requireDevice } from "../services/access.ts";
import { deviceName } from "../services/notifier.ts";
import { theftTrack } from "../services/theft.ts";
import type { Sql } from "../db.ts";
import { idParams } from "./devices.ts";

// Temporary links to the live position of a device for who has no account ("I'm on my
// way"): created by the owner for 1-24 hours, revocable, listed while active. The page of
// the link (web app, /#/l/<token>) reads only name, color and latest position: no history,
// no data of the tracker, no account. The token (32 random bytes) is stored as its hash;
// an expired, revoked or unknown token, or one of a blocked user, gets the same 404.
//
// The links of a theft (src/routes/theft.ts) open the same page with the plate and the route of
// the car from the theft on; they are listed there and end with it.

export const MAX_ACTIVE_LINKS = 5;
const KEEP_ENDED = "7 days";
/** The last view is written at most this often */
const VIEW_EVERY = "1 minute";

const newLink = z.strictObject({
	hours: z.number().int().min(1).max(24),
	label: z.string().trim().max(40).default("")
});
/** Active links of a vehicle: the ones of a theft, or the others */
export const activeLinks = (sql: Sql, deviceId: number, theftId: number | null = null) => sql`
	SELECT id, label, expires_at AS "expiresAt", created_at AS "createdAt", last_viewed_at AS "lastViewedAt"
	FROM live_links WHERE device_id = ${deviceId} AND theft_id IS NOT DISTINCT FROM ${theftId} AND revoked_at IS NULL AND expires_at > now()
	ORDER BY created_at DESC`;

/** New link; at most MAX_ACTIVE_LINKS of each kind */
export async function createLink ({ sql, config }: Context, deviceId: number, userId: number, link: { hours: number; label: string },
	theftId: number | null = null): Promise<{ id: number; url: string; expiresAt: Date }> {
	const token = randomToken();
	const [row] = await sql.begin(async tx => {
		await lockCount(tx, deviceId);
		return tx<{ id: number; expiresAt: Date }[]>`
			INSERT INTO live_links (device_id, user_id, token_hash, label, expires_at, theft_id)
			SELECT ${deviceId}, ${userId}, ${hashToken(token)}, ${link.label}, now() + make_interval(hours => ${link.hours}), ${theftId}::bigint
			WHERE (SELECT count(*) FROM live_links WHERE device_id = ${deviceId} AND theft_id IS NOT DISTINCT FROM ${theftId}::bigint
				AND revoked_at IS NULL AND expires_at > now()) < ${MAX_ACTIVE_LINKS}
			RETURNING id, expires_at AS "expiresAt"`;
	});
	if (!row) throw badRequest(`At most ${MAX_ACTIVE_LINKS} active links`, "too_many_links");
	return { id: row.id, url: `${config.PUBLIC_URL}/#/l/${token}`, expiresAt: row.expiresAt };
}

const tokenParams = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{32,100}$/) });

export function registerLinkRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql, config } = ctx;

	app.get("/api/devices/:id/links", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireDevice(sql, request.auth!.user, id, "owner");
		return { links: await activeLinks(sql, id), max: MAX_ACTIVE_LINKS };
	});

	/** New link: its address is returned only now */
	app.post("/api/devices/:id/links", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(newLink, request.body);
		await requireDevice(sql, request.auth!.user, id, "owner");
		requireRecentLogin(request);
		const created = await createLink(ctx, id, request.auth!.user.id, body);
		return { ...created, links: await activeLinks(sql, id) };
	});

	app.delete("/api/links/:id", async (request) => {
		const { id } = parse(idParams, request.params);
		const [link] = await sql<{ device_id: number; theft_id: string | null }[]>`SELECT device_id, theft_id FROM live_links WHERE id = ${id} AND revoked_at IS NULL`;
		if (!link) throw notFound("Link not found");
		await requireDevice(sql, request.auth!.user, link.device_id, "owner").catch(() => {
			throw notFound("Link not found");
		});
		await sql`UPDATE live_links SET revoked_at = now() WHERE id = ${id}`;
		return { links: await activeLinks(sql, link.device_id, link.theft_id === null ? null : Number(link.theft_id)) };
	});

	/** The page of the link, without an account */
	app.get("/api/public/links/:token", {
		config: { auth: "none", rateLimit: { max: config.AUTH_RATE_LIMIT * 6, timeWindow: "1 minute" } }
	}, async (request) => {
		const params = tokenParams.safeParse(request.params);
		if (!params.success) throw notFound("Link not found");
		const { token } = params.data;
		// The page already open asks only for the new points of the route
		const { after } = parse(z.strictObject({ after: z.iso.datetime({ offset: true }).optional() }), request.query);
		const [link] = await sql<{ id: number; device_id: number; expires_at: Date; name: string; imei: string | null; color: string; kind: string; plate: string; theft_id: string | null }[]>`
			UPDATE live_links l SET last_viewed_at = now()
			FROM devices d WHERE d.id = l.device_id AND l.token_hash = ${hashToken(token)} AND l.revoked_at IS NULL AND l.expires_at > now()
				AND l.user_id IN (SELECT id FROM users WHERE NOT disabled)
				AND (l.last_viewed_at IS NULL OR l.last_viewed_at < now() - ${VIEW_EVERY}::interval)
			RETURNING l.id, l.device_id, l.expires_at, l.theft_id, d.name, d.imei, d.color, d.kind, d.plate`;
		const found = link ?? (await sql<NonNullable<typeof link>[]>`
			SELECT l.id, l.device_id, l.expires_at, l.theft_id, d.name, d.imei, d.color, d.kind, d.plate FROM live_links l JOIN devices d ON d.id = l.device_id
			WHERE l.token_hash = ${hashToken(token)} AND l.revoked_at IS NULL AND l.expires_at > now()
				AND l.user_id IN (SELECT id FROM users WHERE NOT disabled)`)[0];
		if (!found) throw notFound("Link not found");
		const [position] = await sql<{ lat: number; lon: number; time: Date; speed: number | null; moving: boolean }[]>`
			SELECT lat, lon, time, speed, status = 0 AS moving FROM positions
			WHERE device_id = ${found.device_id} AND time > now() - interval '60 days' AND lat IS NOT NULL
			ORDER BY time DESC LIMIT 1`;
		const [theft] = found.theft_id === null ? [] : await sql<{ since: Date }[]>`SELECT since FROM thefts WHERE id = ${found.theft_id}`;
		return {
			name: deviceName(found),
			color: found.color,
			kind: found.kind,
			expiresAt: found.expires_at,
			position: position
				? { lat: position.lat, lon: position.lon, time: position.time, speed: position.moving ? position.speed : null }
				: null,
			...(theft ? { theft: { plate: found.plate, since: theft.since, track: await theftTrack(sql, found.device_id, theft.since, null, after ? new Date(after) : null) } } : {})
		};
	});
}

/** Job: links ended (expired or revoked) for some days removed */
export async function purgeLinks (ctx: Context): Promise<void> {
	await ctx.sql`DELETE FROM live_links WHERE expires_at < now() - ${KEEP_ENDED}::interval OR revoked_at < now() - ${KEEP_ENDED}::interval`;
}
