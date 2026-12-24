import type { Sql } from "../db.ts";
import type { DeviceKind } from "./access.ts";
import { tripsOfHistory } from "./analytics.ts";
import type { TrackPoint, TrackerPeriods, Trip } from "./analytics.ts";

// Trips of a period, the same for every view: a trip belongs to the period (day, month, list) it
// starts in, whole. Its tag (purpose, note, driver) follows the trip even when late points move
// its start.

/**
 * The points are read this far around the period, so a trip across its edge keeps its start, its
 * tag and all its km, even a night and a day at the wheel. Longer trips across the edge are cut
 * there.
 */
export const TRIP_EDGE = "24 hours";
const TRIP_EDGE_MS = 24 * 3600e3;

/** Trips of some points of a device, each with the rule of what recorded them (tracker or phone) */
export async function tripsOf (sql: Sql, device: { id: number; kind: DeviceKind }, points: TrackPoint[]): Promise<Trip[]> {
	if (device.kind === "phone") return tripsOfHistory("phone", points, null);
	// The points have the resolution of a second
	const periods: TrackerPeriods = await sql<{ since: Date; until: Date | null }[]>`
		SELECT date_trunc('second', installed_at) AS since, removed_at AS until FROM tracker_installations WHERE vehicle_id = ${device.id}`;
	return tripsOfHistory(device.kind, points, device.kind === "tracker" && periods.length === 0 ? null : periods);
}

/** The trips that start in the period, both ends included */
export async function tripsIn (sql: Sql, device: { id: number; kind: DeviceKind }, from: Date, to: Date): Promise<Trip[]> {
	const points = await sql<TrackPoint[]>`
		SELECT time, lat, lon, speed, status, stale, events FROM positions
		WHERE device_id = ${device.id} AND time BETWEEN ${new Date(from.getTime() - TRIP_EDGE_MS)} AND ${new Date(to.getTime() + TRIP_EDGE_MS)}
		ORDER BY time`;
	return (await tripsOf(sql, device, points)).filter(trip => trip.start >= from && trip.start <= to);
}

/** The trip under way at a moment, null when the car was parked */
export async function tripAt (sql: Sql, device: { id: number; kind: DeviceKind }, at: Date): Promise<Trip | null> {
	const trips = await tripsIn(sql, device, new Date(at.getTime() - TRIP_EDGE_MS), at);
	return trips.findLast(trip => trip.end >= at) ?? null;
}

/**
 * The tag of each trip among some, by their start: the one saved on its start, otherwise the first
 * one inside it (points arrived later made the trip start earlier, or joined two trips)
 */
export function tagsOf<T extends { start: Date }> (trips: Pick<Trip, "start" | "end">[], tags: T[]): (T | null)[] {
	const sorted = [...tags].sort((a, b) => a.start.getTime() - b.start.getTime());
	return trips.map(trip => sorted.find(tag => tag.start >= trip.start && tag.start <= trip.end) ?? null);
}
