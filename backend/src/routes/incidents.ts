import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { badRequest, notFound, parse } from "../http/errors.ts";
import { requireRecentLogin } from "../http/session.ts";
import { requireTracker } from "../services/access.ts";
import { addQuietPlace, lastSilence, quietPlaces } from "../services/silence.ts";
import { endSilence, seeIncident } from "../services/incidents.ts";
import { idParams } from "./devices.ts";

// Alarms that wait for an answer (src/services/incidents.ts): "seen it", who is told when the
// owner doesn't answer, the places where the silence of the tracker is normal.

const alarmParams = z.strictObject({ id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const placeParams = idParams.extend({ placeId: z.coerce.number().int().positive().max(2 ** 31 - 1) });
const followup = z.strictObject({
	// The alarm told again to the owner after a few minutes without an answer
	repeat: z.boolean().optional(),
	// The motion alone waits for an answer too
	motion: z.boolean().optional(),
	// Among the people who see the vehicle, null = nobody
	contactId: z.number().int().positive().max(2 ** 31 - 1).nullable().optional()
});

export function registerIncidentRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql } = ctx;

	/** Without a recent login: it must be quick, and it turns nothing off */
	app.post("/api/alarms/:id/seen", async (request) => {
		const { id } = parse(alarmParams, request.params);
		const userId = request.auth!.user.id;
		const [incident] = await sql<{ open: boolean; by: string | null }[]>`
			SELECT i.closed_at IS NULL AS open, (SELECT name FROM users WHERE id = i.seen_by) AS by
			FROM alarm_incidents i JOIN device_users du ON du.device_id = i.device_id AND du.user_id = ${userId}
				AND (du.expires_at IS NULL OR du.expires_at > now())
			WHERE i.id = ${id} AND (du.role = 'owner' OR i.contact_id = ${userId})`;
		if (!incident) throw notFound("Alarm not found");
		// Two phones at the same time: the first one counts
		const closed = incident.open && await seeIncident(ctx, id, userId);
		return { ok: true, closed, by: closed ? request.auth!.user.name : incident.by };
	});

	const settings = async (deviceId: number, userId: number) => {
		const [row] = await sql<{ repeat: boolean; motion: boolean; contactId: number | null }[]>`
			SELECT alarm_repeat AS repeat, alarm_motion AS motion,
				(SELECT user_id FROM device_users WHERE device_id = ${deviceId} AND alarm_contact AND (expires_at IS NULL OR expires_at > now())) AS "contactId"
			FROM device_users WHERE device_id = ${deviceId} AND user_id = ${userId}`;
		return row!;
	};

	app.get("/api/devices/:id/alarm-followup", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		return settings(id, request.auth!.user.id);
	});

	app.patch("/api/devices/:id/alarm-followup", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(followup, request.body);
		await requireTracker(sql, request.auth!.user, id);
		const userId = request.auth!.user.id;
		const now = await settings(id, userId);
		const lost = now.contactId !== null && body.contactId !== undefined && body.contactId !== now.contactId;
		if (lost || (now.repeat && body.repeat === false) || (now.motion && body.motion === false)) requireRecentLogin(request);
		await sql.begin(async tx => {
			if (body.contactId !== undefined) {
				await tx`UPDATE device_users SET alarm_contact = false WHERE device_id = ${id} AND alarm_contact`;
				if (body.contactId !== null) {
					const chosen = await tx`
						UPDATE device_users SET alarm_contact = true
						WHERE device_id = ${id} AND user_id = ${body.contactId} AND role = 'viewer' AND (expires_at IS NULL OR expires_at > now())`;
					if (chosen.count !== 1) throw badRequest("Only someone who already sees the vehicle", "not_a_viewer");
				}
			}
			await tx`
				UPDATE device_users SET alarm_repeat = ${body.repeat ?? tx`alarm_repeat`}, alarm_motion = ${body.motion ?? tx`alarm_motion`}
				WHERE device_id = ${id} AND user_id = ${userId}`;
		});
		return settings(id, userId);
	});

	const places = async (deviceId: number) => {
		const last = await lastSilence(sql, deviceId);
		return {
			places: await quietPlaces(sql, deviceId),
			lastSilence: last && { since: last.since, after: last.reason, lat: last.lat, lon: last.lon }
		};
	};

	app.get("/api/devices/:id/quiet-places", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		return places(id);
	});

	/** "It's normal here": where the last silence began */
	app.post("/api/devices/:id/quiet-places", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		// From now on it says less
		requireRecentLogin(request);
		const last = await lastSilence(sql, id);
		// After an alarm it is always told: a place would change nothing
		if (last?.reason !== "trip" || last.lat === null || last.lon === null) throw badRequest("No silence with a known place", "no_silence");
		await addQuietPlace(sql, id, { lat: last.lat, lon: last.lon }, false);
		await endSilence(ctx, id);
		return places(id);
	});

	app.delete("/api/devices/:id/quiet-places/:placeId", async (request) => {
		const { id, placeId } = parse(placeParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		const deleted = await sql`DELETE FROM quiet_places WHERE id = ${placeId} AND device_id = ${id}`;
		if (deleted.count !== 1) throw notFound("Place not found");
		return places(id);
	});
}
