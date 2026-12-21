import type { Context } from "../context.ts";
import type { DeviceKind } from "./access.ts";
import { ALARM_EVENTS, EVENT } from "../protocol/protocol.ts";
import { allowLongStatements, MAINTENANCE_TIMEOUT_MS } from "../db.ts";
import type { Sql } from "../db.ts";
import { CONNECTION_COST, FRAME_OVERHEAD, averageScore, tripsOfKind } from "./analytics.ts";
import type { TrackPoint } from "./analytics.ts";

// Summary of a device per local day (TIMEZONE): km, driving time, trips with the business /
// personal km of the trip log (each trip whole in the day it starts in, as in the trip log),
// resting voltage of the car battery, bytes on the SIM, alarm points, driving style (harsh
// manoeuvres, score of the trips, crashes). The job stores the past
// days (the last ones again: the offline spool of a tracker sends late points; older ones are
// marked in daily_pending), today is computed when asked. It feeds the statistics over months,
// the health of the car battery and the odometer.

/** Days recomputed at every run, for the late points (older ones: daily_pending, 2 days) */
const RECOMPUTE_DAYS = 3;
/** First summary of a device: at most this far back */
const BACKFILL_DAYS = 400;
/** Kept for years (small rows); phones (people) for a bit more than a year */
const KEEP_DAYS = { tracker: 3 * 366, vehicle: 3 * 366, phone: 400 };
/**
 * A trip belongs to the day it starts in, whole, as in the trip log: the points are read this
 * far around the day, so a trip across midnight keeps its start (and its tag in the trip log)
 * and its km after midnight, even a night and a day at the wheel. Longer trips across midnight
 * are cut at the edge. Three days of points for a day: still few rows for a vehicle.
 */
const TRIP_EDGE = "24 hours";
/** Voltage of a battery at rest: parked for at least this long */
const REST_AFTER_MS = 2 * 3600e3;

export interface DayStats {
	day: string;
	distanceKm: number;
	businessKm: number;
	personalKm: number;
	drivingMin: number;
	trips: number;
	maxSpeed: number;
	restVoltage: number | null;
	minVoltage: number | null;
	trafficBytes: number;
	alarms: number;
	/** Alarms of the car's own anti-theft (their starts) */
	carAlarms: number;
	/** Harsh brakings, accelerations and turns of the trips */
	harshEvents: number;
	/** Score 0-100 of the trips, weighted by their km; null without trips */
	drivingScore: number | null;
	/** Points with a crash (impact) */
	crashes: number;
}

interface Device {
	id: number;
	kind: DeviceKind;
}

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

function median (values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Median voltage of the points parked for at least 2 hours since the last movement */
export function restVoltage (points: (TrackPoint & { voltage: number | null })[], lastMovingBefore: Date | null): number | null {
	let lastMoving = lastMovingBefore?.getTime() ?? null;
	const values: number[] = [];
	for (const point of points) {
		if (point.status === 0) lastMoving = point.time.getTime();
		else if (point.voltage !== null && lastMoving !== null && point.time.getTime() - lastMoving >= REST_AFTER_MS) values.push(point.voltage);
	}
	const value = median(values);
	return value === null ? null : round(value, 2);
}

/** Today in the time zone, YYYY-MM-DD */
export async function today (sql: Sql, timeZone: string): Promise<string> {
	const [row] = await sql<{ day: string }[]>`SELECT to_char(now() AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS day`;
	return row!.day;
}

export async function computeDay (sql: Sql, timeZone: string, device: Device, day: string): Promise<DayStats> {
	const [bounds] = await sql<{ start: Date; end: Date }[]>`
		SELECT (${day}::date::timestamp AT TIME ZONE ${timeZone}) AS start, ((${day}::date + 1)::timestamp AT TIME ZONE ${timeZone}) AS end`;
	const { start, end } = bounds!;
	// One query after the other: a summary of many devices and days must leave connections of
	// the pool to the trackers (see QUERY_CONCURRENCY in db.ts)
	const around = await sql<(TrackPoint & { voltage: number | null; events: number })[]>`
		SELECT time, lat, lon, speed, status, stale, voltage, events FROM positions
		WHERE device_id = ${device.id} AND time >= ${start}::timestamptz - ${TRIP_EDGE}::interval
			AND time < ${end}::timestamptz + ${TRIP_EDGE}::interval
		ORDER BY time`;
	const tags = await sql<{ start: Date; purpose: string | null }[]>`
		SELECT start, purpose FROM trip_tags WHERE device_id = ${device.id} AND start >= ${start} AND start < ${end}`;
	const [traffic] = await sql<{ frames: number; bytes: number; connections: number }[]>`
		SELECT (count(*) FILTER (WHERE frame_type <> 0))::int AS frames, COALESCE(sum(bytes), 0)::int AS bytes,
			(count(*) FILTER (WHERE frame_type = 0))::int AS connections
		FROM traffic WHERE device_id = ${device.id} AND time >= ${start} AND time < ${end}`;
	const [before] = await sql<{ time: Date | null }[]>`
		SELECT max(time) AS time FROM positions
		WHERE device_id = ${device.id} AND status = 0 AND time < ${start} AND time > ${start}::timestamptz - interval '3 days'`;
	const inDay = (time: Date) => time >= start && time < end;
	const points = around.filter(point => inDay(point.time));
	const trips = tripsOfKind(device.kind, around).filter(trip => inDay(trip.start));
	const purposes = new Map(tags.map(tag => [tag.start.getTime(), tag.purpose]));
	const km = (purpose: string) => round(trips.filter(trip => purposes.get(trip.start.getTime()) === purpose).reduce((sum, trip) => sum + trip.distanceKm, 0), 3);
	const voltages = points.map(point => point.voltage).filter((value): value is number => value !== null);
	return {
		day,
		distanceKm: round(trips.reduce((sum, trip) => sum + trip.distanceKm, 0), 3),
		businessKm: km("business"),
		personalKm: km("personal"),
		drivingMin: trips.reduce((sum, trip) => sum + trip.durationMin, 0),
		trips: trips.length,
		maxSpeed: trips.reduce((max, trip) => Math.max(max, trip.maxSpeed), 0),
		restVoltage: device.kind === "tracker" ? restVoltage(points, before!.time) : null,
		minVoltage: voltages.length ? round(Math.min(...voltages), 2) : null,
		trafficBytes: traffic!.bytes + traffic!.frames * FRAME_OVERHEAD + traffic!.connections * CONNECTION_COST,
		alarms: points.filter(point => (point.events & ALARM_EVENTS) !== 0).length,
		carAlarms: points.filter(point => (point.events & EVENT.CAR_ALARM) !== 0).length,
		harshEvents: trips.reduce((sum, trip) => sum + trip.harshBrakes + trip.harshAccels + trip.harshTurns, 0),
		drivingScore: averageScore(trips),
		crashes: points.filter(point => (point.events & EVENT.CRASH) !== 0).length
	};
}

export async function storeDay (sql: Sql, deviceId: number, stats: DayStats): Promise<void> {
	await sql`
		INSERT INTO daily_stats (device_id, day, distance_km, business_km, personal_km, driving_min, trips, max_speed,
			rest_voltage, min_voltage, traffic_bytes, alarms, car_alarms, harsh_events, driving_score, crashes)
		VALUES (${deviceId}, ${stats.day}, ${stats.distanceKm}, ${stats.businessKm}, ${stats.personalKm}, ${stats.drivingMin},
			${stats.trips}, ${stats.maxSpeed}, ${stats.restVoltage}, ${stats.minVoltage}, ${stats.trafficBytes}, ${stats.alarms},
			${stats.carAlarms}, ${stats.harshEvents}, ${stats.drivingScore}, ${stats.crashes})
		ON CONFLICT (device_id, day) DO UPDATE SET distance_km = excluded.distance_km, business_km = excluded.business_km,
			personal_km = excluded.personal_km, driving_min = excluded.driving_min, trips = excluded.trips,
			max_speed = excluded.max_speed, rest_voltage = excluded.rest_voltage, min_voltage = excluded.min_voltage,
			traffic_bytes = excluded.traffic_bytes, alarms = excluded.alarms, car_alarms = excluded.car_alarms,
			harsh_events = excluded.harsh_events, driving_score = excluded.driving_score, crashes = excluded.crashes`;
}

/** Marks of late points given back (a failed run): the earliest time stays */
async function restorePending (sql: Sql, pending: [number, Date][]): Promise<void> {
	for (const [deviceId, since] of pending) {
		await sql`
			INSERT INTO daily_pending (device_id, since) VALUES (${deviceId}, ${since})
			ON CONFLICT (device_id) DO UPDATE SET since = LEAST(daily_pending.since, excluded.since)`;
	}
}

/**
 * Stores the past days not summarized yet, the last ones again and those that received late
 * points (daily_pending, marked by a trigger on the positions). A device that fails is logged
 * and keeps its mark for the next run; the other devices go on.
 */
export async function updateDailyStats (ctx: Context): Promise<void> {
	const { sql, config } = ctx;
	// Taken now: points arriving from here on mark their device again for the next run
	const pending = new Map((await sql<{ device_id: number; since: Date }[]>`DELETE FROM daily_pending RETURNING device_id, since`)
		.map(row => [row.device_id, row.since]));
	let current: string;
	let devices: (Device & { last: string | null; first: string | null })[];
	try {
		current = await today(sql, config.TIMEZONE);
		// The first point of every device over the months, on the compressed chunks: the only
		// statement of the job that reads more than a day. The days are then summarized one by one
		devices = await sql.begin(async tx => {
			await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
			return tx<(Device & { last: string | null; first: string | null })[]>`
				SELECT d.id, d.kind,
					(SELECT to_char(max(day), 'YYYY-MM-DD') FROM daily_stats WHERE device_id = d.id) AS last,
					(SELECT to_char(min(time) AT TIME ZONE ${config.TIMEZONE}, 'YYYY-MM-DD') FROM positions
						WHERE device_id = d.id AND time > now() - ${`${BACKFILL_DAYS} days`}::interval) AS first
				FROM devices d WHERE d.registered_at IS NOT NULL AND EXISTS (SELECT 1 FROM device_users WHERE device_id = d.id)`;
		});
	} catch (error) {
		await restorePending(sql, [...pending]);
		throw error;
	}
	// Marks of the devices left out (removed, never registered) are dropped
	const failed: [number, Date][] = [];
	for (const device of devices) {
		if (!device.first) continue;
		const since = pending.get(device.id) ?? null;
		try {
			// From the earliest of: the last stored days again, the day of the oldest late point
			// (or the day before, when the point can belong to a trip started then)
			const days = await sql<{ day: string }[]>`
				SELECT to_char(day, 'YYYY-MM-DD') AS day FROM generate_series(
					GREATEST(${device.first}::date, LEAST(
						COALESCE(${device.last}::date - ${RECOMPUTE_DAYS - 1}::int, ${device.first}::date),
						((${since}::timestamptz - ${TRIP_EDGE}::interval) AT TIME ZONE ${config.TIMEZONE})::date)),
					${current}::date - 1, interval '1 day') day`;
			for (const { day } of days) await storeDay(sql, device.id, await computeDay(sql, config.TIMEZONE, device, day));
		} catch (error) {
			ctx.log.error({ err: error, deviceId: device.id }, "Daily statistics not updated");
			if (since) failed.push([device.id, since]);
		}
	}
	await restorePending(sql, failed);
	for (const kind of ["tracker", "vehicle", "phone"] as const) {
		await sql`
			DELETE FROM daily_stats WHERE day < now()::date - ${KEEP_DAYS[kind]}::int
				AND device_id IN (SELECT id FROM devices WHERE kind = ${kind})`;
	}
}

/** Stored days of a period (until today when to is null) and today computed now */
export async function daysOf (sql: Sql, timeZone: string, device: Device, from: string, to: string | null = null): Promise<DayStats[]> {
	const current = await today(sql, timeZone);
	const last = to ?? current;
	const rows = await sql<DayStats[]>`
		SELECT to_char(day, 'YYYY-MM-DD') AS day, distance_km AS "distanceKm", business_km AS "businessKm", personal_km AS "personalKm",
			driving_min AS "drivingMin", trips, max_speed AS "maxSpeed", rest_voltage AS "restVoltage", min_voltage AS "minVoltage",
			traffic_bytes::float AS "trafficBytes", alarms, car_alarms AS "carAlarms", harsh_events AS "harshEvents",
			driving_score AS "drivingScore", crashes
		FROM daily_stats WHERE device_id = ${device.id} AND day >= ${from}::date AND day <= ${last}::date AND day < ${current}::date
		ORDER BY day`;
	return from <= current && last >= current ? [...rows, await computeDay(sql, timeZone, device, current)] : rows;
}

/** Recomputes a past day after a change of the trip log */
export async function refreshDay (sql: Sql, timeZone: string, device: Device, day: string): Promise<void> {
	if (day < await today(sql, timeZone)) await storeDay(sql, device.id, await computeDay(sql, timeZone, device, day));
}
