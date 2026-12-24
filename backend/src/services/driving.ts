import type { Context } from "../context.ts";
import type { Sql, Tx } from "../db.ts";
import { STATUS } from "../protocol/protocol.ts";
import { inSchedule } from "./schedule.ts";
import type { Schedule } from "./schedule.ts";

// Alerts on the trips of a device, chosen by each user who sees it (owner or viewer):
// - speed: a point faster than the limit of the user (a young driver, a car lent)
// - hours: the device moving in some hours of the week (the car out at night)
// One notification per trip and alert: a stop longer than TRIP_GAP_MS ends the trip, as for
// the trips of the analysis. Points older than MAX_DELAY_MS (an offline queue sent later)
// don't notify: the moment has passed, the history shows them.

const TRIP_GAP_MS = 5 * 60e3;
const MAX_DELAY_MS = 30 * 60e3;

export interface DrivingPoint {
	time: Date;
	lat: number | null;
	lon: number | null;
	speed: number | null;
	status: number;
	stale: boolean;
}

interface AlertRow {
	user_id: number;
	speed_alert: number | null;
	speed_alerted_at: Date | null;
	usage_schedule: Schedule | null;
	usage_alerted_at: Date | null;
}

/**
 * The moving points (in order) that start a notified trip, and the time of the last point of
 * the notified trip. [alertedAt]: the end of the trip notified before; points up to it were
 * already seen.
 */
export function tripAlerts (points: DrivingPoint[], alertedAt: Date | null, matches: (point: DrivingPoint) => boolean,
	now = Date.now()): { notify: DrivingPoint[]; alertedAt: Date | null } {
	let last = alertedAt?.getTime() ?? null;
	const notify: DrivingPoint[] = [];
	for (const point of points) {
		const time = point.time.getTime();
		if (last !== null && time <= last) continue;
		if (last !== null && time - last <= TRIP_GAP_MS) {
			// Same trip, already notified
			last = time;
		} else if (matches(point) && now - time <= MAX_DELAY_MS) {
			notify.push(point);
			last = time;
		}
	}
	return { notify, alertedAt: last === null ? null : new Date(last) };
}

/** Points just stored of a device (any order, also already seen): speed and hours of its trips */
export async function alertDriving (ctx: Context, deviceId: number, points: DrivingPoint[], now = Date.now()): Promise<void> {
	const moving = points
		.filter(point => point.status === STATUS.MOVING && !point.stale && point.lat !== null)
		.sort((a, b) => a.time.getTime() - b.time.getTime());
	if (moving.length === 0) return;
	// Only the users who still see the device (shares can expire)
	const rows = await ctx.sql<AlertRow[]>`
		SELECT du.user_id, du.speed_alert, du.speed_alerted_at, du.usage_schedule, du.usage_alerted_at
		FROM device_users du JOIN users u ON u.id = du.user_id AND NOT u.disabled
		WHERE du.device_id = ${deviceId} AND (du.expires_at IS NULL OR du.expires_at > now())
			AND (du.speed_alert IS NOT NULL OR du.usage_schedule IS NOT NULL)`;
	const errors: unknown[] = [];
	for (const row of rows) {
		try {
			if (row.speed_alert !== null) {
				const limit = row.speed_alert;
				await notifyTrips(ctx, deviceId, row.user_id, "speed_alerted_at", row.speed_alerted_at,
					tripAlerts(moving, row.speed_alerted_at, point => (point.speed ?? 0) > limit, now),
					point => ({ kind: "speeding", extra: { speed: Math.round(point.speed!), limit } }));
			}
			if (row.usage_schedule !== null) {
				const schedule = row.usage_schedule;
				await notifyTrips(ctx, deviceId, row.user_id, "usage_alerted_at", row.usage_alerted_at,
					tripAlerts(moving, row.usage_alerted_at, point => inSchedule(schedule, point.time, ctx.config.TIMEZONE), now),
					() => ({ kind: "usage_hours", extra: {} }));
			}
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) throw errors[0];
}

async function notifyTrips (ctx: Context, deviceId: number, userId: number, column: "speed_alerted_at" | "usage_alerted_at", before: Date | null,
	result: { notify: DrivingPoint[]; alertedAt: Date | null },
	notification: (point: DrivingPoint) => { kind: "speeding" | "usage_hours"; extra: { speed?: number; limit?: number } }): Promise<void> {
	if (result.alertedAt === null || result.alertedAt.getTime() === before?.getTime()) return;
	// Conditional update: concurrent batches of the same device don't notify twice
	const mark = (db: Sql | Tx) => db`
		UPDATE device_users SET ${ctx.sql(column)} = ${result.alertedAt}
		WHERE device_id = ${deviceId} AND user_id = ${userId} AND ${ctx.sql(column)} IS NOT DISTINCT FROM ${before}`;
	if (result.notify.length === 0) {
		await mark(ctx.sql);
		return;
	}
	await ctx.notifier.together(async (tx, notifier) => {
		if ((await mark(tx)).count !== 1) return;
		for (const point of result.notify) {
			const { kind, extra } = notification(point);
			await notifier.notifyUser(userId, deviceId, kind, point.time, extra, { lat: point.lat, lon: point.lon });
		}
	});
}
