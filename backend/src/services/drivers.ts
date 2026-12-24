import type { Sql } from "../db.ts";
import { averageScore } from "./analytics.ts";
import type { Trip } from "./analytics.ts";
import { tagsOf } from "./trips.ts";

// Who drove a trip. The phone of a user that recognizes a car (its Bluetooth, Android Auto)
// sends its fixes naming that car while it is in it (src/routes/phones.ts): every batch extends
// the stay of the user in the car (driver_presence), a stay closer than MERGE_GAP_MS to the
// previous one continues it. A trip gets the user who was in the car for most of it; the owner
// can choose another one on the trip (trip_tags.driver_id), which wins.

export const MERGE_GAP_MS = 10 * 60e3;
// Stays kept: as long as the positions of the cars
const KEEP_DAYS_DEFAULT = 365;

export interface Driver {
	id: number;
	name: string;
	/** manual: chosen by the owner on the trip; phone: recognized by the phone of the driver */
	source: "manual" | "phone";
}

/** The stay of a user in a car from start to end (a batch of fixes), merged with a close one */
export async function recordPresence (sql: Sql, deviceId: number, userId: number, start: Date, end: Date): Promise<void> {
	await sql.begin(async tx => {
		// One stay at a time per user and car: batches of two phones of the same user can't race
		await tx`SELECT pg_advisory_xact_lock(hashtext('driver_presence'), ${userId})`;
		const [near] = await tx<{ start: Date; end: Date }[]>`
			SELECT start, "end" FROM driver_presence
			WHERE device_id = ${deviceId} AND user_id = ${userId}
				AND "end" >= ${new Date(start.getTime() - MERGE_GAP_MS)} AND start <= ${new Date(end.getTime() + MERGE_GAP_MS)}
			ORDER BY start LIMIT 1`;
		if (near) {
			await tx`
				UPDATE driver_presence SET start = LEAST(start, ${start}), "end" = GREATEST("end", ${end})
				WHERE device_id = ${deviceId} AND user_id = ${userId} AND start = ${near.start}`;
		} else {
			await tx`INSERT INTO driver_presence (device_id, user_id, start, "end") VALUES (${deviceId}, ${userId}, ${start}, ${end})`;
		}
	});
}

/** The stays in the times of some fixes: a new one after each pause longer than MERGE_GAP_MS */
export function staysOf (times: number[]): { start: Date; end: Date }[] {
	const stays: { start: Date; end: Date }[] = [];
	for (const time of [...times].sort((a, b) => a - b)) {
		const last = stays.at(-1);
		if (last && time - last.end.getTime() <= MERGE_GAP_MS) last.end = new Date(time);
		else stays.push({ start: new Date(time), end: new Date(time) });
	}
	return stays;
}

/** Overlap in ms of two intervals */
const overlap = (a: { start: Date; end: Date }, b: { start: Date; end: Date }) =>
	Math.max(0, Math.min(a.end.getTime(), b.end.getTime()) - Math.max(a.start.getTime(), b.start.getTime()));

/**
 * The driver of each trip: the one chosen on the trip, else the user in the car for most of
 * it (a stay that covers at least a moment of the trip), else null
 */
export async function tripDrivers (sql: Sql, deviceId: number, trips: Pick<Trip, "start" | "end">[]): Promise<(Driver | null)[]> {
	if (trips.length === 0) return [];
	const from = trips[0]!.start, to = trips.at(-1)!.end;
	const chosen = await sql<{ start: Date; id: number; name: string }[]>`
		SELECT t.start, u.id, u.name FROM trip_tags t JOIN users u ON u.id = t.driver_id
		WHERE t.device_id = ${deviceId} AND t.start BETWEEN ${from} AND ${to}`;
	const stays = await sql<{ user_id: number; name: string; start: Date; end: Date }[]>`
		SELECT p.user_id, u.name, p.start, p."end" FROM driver_presence p JOIN users u ON u.id = p.user_id
		WHERE p.device_id = ${deviceId} AND p."end" >= ${from} AND p.start <= ${to}`;
	const byHand = tagsOf(trips, chosen);
	return trips.map((trip, i) => {
		const manual = byHand[i];
		if (manual) return { id: manual.id, name: manual.name, source: "manual" };
		// A trip of a phone ends at its last fix, the stay with it: a moment counts
		const span = { start: trip.start, end: new Date(Math.max(trip.end.getTime(), trip.start.getTime() + 1)) };
		const time = new Map<number, { name: string; ms: number }>();
		for (const stay of stays) {
			const ms = overlap(span, { start: stay.start, end: new Date(stay.end.getTime() + 1) });
			if (ms <= 0) continue;
			const item = time.get(stay.user_id) ?? { name: stay.name, ms: 0 };
			item.ms += ms;
			time.set(stay.user_id, item);
		}
		const best = [...time.entries()].sort((a, b) => b[1].ms - a[1].ms || a[0] - b[0])[0];
		return best ? { id: best[0], name: best[1].name, source: "phone" } : null;
	});
}

export interface DriverTotals {
	/** null: trips without a driver */
	id: number | null;
	name: string | null;
	trips: number;
	distanceKm: number;
	drivingMin: number;
	/** Score of their trips, weighted by km */
	score: number | null;
}

/** Totals of the period per driver, the most km first, the trips without a driver last */
export function driverTotals (trips: (Pick<Trip, "distanceKm" | "durationMin" | "score"> & { driver: Driver | null })[]): DriverTotals[] {
	const groups = new Map<number | null, { name: string | null; trips: typeof trips }>();
	for (const trip of trips) {
		const key = trip.driver?.id ?? null;
		const group = groups.get(key) ?? { name: trip.driver?.name ?? null, trips: [] };
		group.trips.push(trip);
		groups.set(key, group);
	}
	return [...groups.entries()].map(([id, group]) => ({
		id,
		name: group.name,
		trips: group.trips.length,
		distanceKm: Math.round(group.trips.reduce((sum, trip) => sum + trip.distanceKm, 0) * 1000) / 1000,
		drivingMin: group.trips.reduce((sum, trip) => sum + trip.durationMin, 0),
		score: averageScore(group.trips)
	})).sort((a, b) => (a.id === null ? 1 : 0) - (b.id === null ? 1 : 0) || b.distanceKm - a.distanceKm);
}

/**
 * Who can be chosen as the driver of a trip of a device: its owner, the users it is shared
 * with (also expired shares: past trips) and the friends of the owner, by name
 */
export async function driverChoices (sql: Sql, deviceId: number): Promise<{ id: number; name: string }[]> {
	return await sql<{ id: number; name: string }[]>`
		SELECT u.id, u.name FROM users u WHERE NOT u.disabled AND (
			u.id IN (SELECT user_id FROM device_users WHERE device_id = ${deviceId})
			OR u.id IN (SELECT f.friend_id FROM friendships f JOIN device_users o ON o.user_id = f.user_id
				WHERE o.device_id = ${deviceId} AND o.role = 'owner'))
		ORDER BY u.name, u.id`;
}

/** Stays older than the positions of the cars */
export async function purgePresence (sql: Sql, keepDays = KEEP_DAYS_DEFAULT): Promise<void> {
	await sql`DELETE FROM driver_presence WHERE "end" < now() - ${`${keepDays} days`}::interval`;
}
