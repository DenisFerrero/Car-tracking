import type { Context } from "../context.ts";
import type { Sql } from "../db.ts";
import { STATUS } from "../protocol/protocol.ts";
import { eachOf } from "./each.ts";

// Parking of a vehicle: where and since when, the end of the paid time when there is one
// (a ticket or the disc; none when it's paid by the minute, e.g. Telepass), a reminder
// some minutes before the end and a notification at the end, to who set it. It ends when
// the vehicle leaves (a point moving after it started) or by hand. When the ignition of a
// tracker goes off, or the phone leaves a vehicle without a tracker (its Bluetooth or Android
// Auto disconnected), the owners who want it get a proposal to set it.

/** A point older than this (offline queue sent later) doesn't propose a parking */
const PROMPT_MAX_AGE = 10 * 60e3;
/** At most one proposal per vehicle in this time (more ignition offs in a few minutes) */
const PROMPT_EVERY = 10 * 60e3;
/** A point moving at least this fast after the start ends the parking (km/h) */
const LEAVING_SPEED = 10;
const LEAVING_AFTER = "2 minutes";
/** An end passed by more than this (backend down) is not notified any more */
const EXPIRED_NOTIFY_WITHIN = "1 hour";
const KEEP_ENDED = "30 days";

export interface ParkingRow {
	id: number;
	device_id: number;
	user_id: number;
	lat: number | null;
	lon: number | null;
	started_at: Date;
	expires_at: Date | null;
	remind_minutes: number;
	note: string;
}

export const present = (row: ParkingRow) => ({
	id: row.id,
	lat: row.lat,
	lon: row.lon,
	startedAt: row.started_at,
	expiresAt: row.expires_at,
	remindMinutes: row.remind_minutes,
	note: row.note,
	userId: row.user_id
});

export async function activeParking (sql: Sql, deviceId: number): Promise<ParkingRow | null> {
	const [row] = await sql<ParkingRow[]>`
		SELECT id, device_id, user_id, lat, lon, started_at, expires_at, remind_minutes, note FROM parkings
		WHERE device_id = ${deviceId} AND ended_at IS NULL`;
	return row ?? null;
}

/** Points just stored of a tracker: an ignition off proposes a parking to the owners who want it */
export async function promptParking (ctx: Context, deviceId: number, points: { time: Date; status: number; lat: number | null; lon: number | null }[],
	now = Date.now()): Promise<boolean> {
	const off = points.filter(point => point.status === STATUS.ENGINE_OFF && now - point.time.getTime() <= PROMPT_MAX_AGE).at(-1);
	return off ? propose(ctx, deviceId, off, now) : false;
}

/** The phone left a vehicle at [time]: a proposal where the car was last seen */
export async function promptLeftVehicle (ctx: Context, deviceId: number, time: Date, now = Date.now()): Promise<boolean> {
	if (Math.abs(now - time.getTime()) > PROMPT_MAX_AGE) return false;
	const [last] = await ctx.sql<{ lat: number; lon: number }[]>`
		SELECT lat, lon FROM positions
		WHERE device_id = ${deviceId} AND NOT stale AND lat IS NOT NULL AND time > ${time}::timestamptz - interval '1 day' AND time <= ${time}
		ORDER BY time DESC LIMIT 1`;
	return last ? propose(ctx, deviceId, { time, lat: last.lat, lon: last.lon }, now) : false;
}

async function propose (ctx: Context, deviceId: number, off: { time: Date; lat: number | null; lon: number | null }, now: number): Promise<boolean> {
	if (await activeParking(ctx.sql, deviceId)) return false;
	return ctx.notifier.together(async (tx, notifier) => {
		// In the database: the same point sent again after a restart of the server proposes nothing
		const marked = await tx`
			UPDATE devices SET parking_prompted_at = ${new Date(now)} WHERE id = ${deviceId} AND parking_prompt
				AND (parking_prompted_at IS NULL OR parking_prompted_at <= ${new Date(now - PROMPT_EVERY)})`;
		if (marked.count !== 1) return false;
		const owners = await tx<{ user_id: number }[]>`SELECT user_id FROM device_users WHERE device_id = ${deviceId} AND role = 'owner'`;
		for (const owner of owners) {
			await notifier.notifyParking(owner.user_id, deviceId, "parking_prompt", off.time, {}, { lat: off.lat, lon: off.lon });
		}
		return true;
	});
}

/** Job of every minute: parkings ended by leaving, reminders, ends, old parkings removed */
export async function runParkings (ctx: Context): Promise<void> {
	const { sql } = ctx;
	const left = await sql<{ device_id: number }[]>`
		UPDATE parkings p SET ended_at = now() WHERE ended_at IS NULL AND EXISTS (
			SELECT 1 FROM positions x WHERE x.device_id = p.device_id AND x.time > p.started_at + ${LEAVING_AFTER}::interval
				AND x.status = ${STATUS.MOVING} AND x.speed >= ${LEAVING_SPEED})
		RETURNING device_id`;
	// The widgets that show the car: the parking is over, and so its end
	for (const row of left) ctx.widgets.touch(row.device_id, true);

	// Each one marked and told together; conditional updates: concurrent jobs don't notify twice
	const errors: unknown[] = [];
	const failed = (error: unknown) => errors.push(error);
	const toRemind = await sql<{ id: number }[]>`
		SELECT id FROM parkings WHERE ended_at IS NULL AND reminded_at IS NULL AND remind_minutes > 0 AND expires_at > now()
			AND expires_at - make_interval(mins => remind_minutes) <= now()`;
	await eachOf(toRemind, ({ id }) => ctx.notifier.together(async (tx, notifier) => {
		const [row] = await tx<(ParkingRow & { minutes: number })[]>`
			UPDATE parkings SET reminded_at = now() WHERE id = ${id} AND ended_at IS NULL AND reminded_at IS NULL AND expires_at > now()
			RETURNING id, device_id, user_id, lat, lon, expires_at, CEIL(EXTRACT(EPOCH FROM expires_at - now()) / 60)::int AS minutes`;
		if (row) await notifier.notifyParking(row.user_id, row.device_id, "parking_reminder", row.expires_at!, { minutes: row.minutes }, row);
	})).catch(failed);
	const over = await sql<{ id: number }[]>`SELECT id FROM parkings WHERE ended_at IS NULL AND expired_notified_at IS NULL AND expires_at <= now()`;
	await eachOf(over, async ({ id }) => {
		const ended = await ctx.notifier.together(async (tx, notifier) => {
			const [row] = await tx<(ParkingRow & { late: boolean })[]>`
				UPDATE parkings SET expired_notified_at = now() WHERE id = ${id} AND ended_at IS NULL AND expired_notified_at IS NULL AND expires_at <= now()
				RETURNING id, device_id, user_id, lat, lon, expires_at, expires_at < now() - ${EXPIRED_NOTIFY_WITHIN}::interval AS late`;
			if (row && !row.late) await notifier.notifyParking(row.user_id, row.device_id, "parking_expired", row.expires_at!, {}, row);
			return row;
		});
		if (ended) ctx.widgets.touch(ended.device_id, true);
	}).catch(failed);
	if (errors.length > 0) throw errors[0];
	await sql`DELETE FROM parkings WHERE ended_at < now() - ${KEEP_ENDED}::interval`;
}
