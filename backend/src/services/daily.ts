import type { Context } from "../context.ts";
import type { DeviceKind } from "./access.ts";
import { ALARM_EVENTS, EVENT } from "../protocol/protocol.ts";
import { allowLongStatements, MAINTENANCE_TIMEOUT_MS } from "../db.ts";
import type { Sql } from "../db.ts";
import { CONNECTION_COST, FRAME_OVERHEAD, averageScore } from "./analytics.ts";
import type { TrackPoint } from "./analytics.ts";
import { TRIP_EDGE, tagsOf, tripsOf } from "./trips.ts";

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
		SELECT start, purpose FROM trip_tags WHERE device_id = ${device.id} AND start >= ${start}
			AND start < ${end}::timestamptz + ${TRIP_EDGE}::interval`;
	const [traffic] = await sql<{ frames: number; bytes: number; connections: number }[]>`
		SELECT (count(*) FILTER (WHERE frame_type <> 0))::int AS frames, COALESCE(sum(bytes), 0)::int AS bytes,
			(count(*) FILTER (WHERE frame_type = 0))::int AS connections
		FROM traffic WHERE device_id = ${device.id} AND time >= ${start} AND time < ${end}`;
	const [before] = await sql<{ time: Date | null }[]>`
		SELECT max(time) AS time FROM positions
		WHERE device_id = ${device.id} AND status = 0 AND time < ${start} AND time > ${start}::timestamptz - interval '3 days'`;
	const inDay = (time: Date) => time >= start && time < end;
	const points = around.filter(point => inDay(point.time));
	const trips = (await tripsOf(sql, device, around)).filter(trip => inDay(trip.start));
	const tagged = tagsOf(trips, tags);
	const km = (purpose: string) => round(trips.filter((_, i) => tagged[i]?.purpose === purpose).reduce((sum, trip) => sum + trip.distanceKm, 0), 3);
	const voltages = points.map(point => point.voltage).filter((value): value is number => value !== null);
	return {
		day,
		distanceKm: round(trips.reduce((sum, trip) => sum + trip.distanceKm, 0), 3),
		businessKm: km("business"),
		personalKm: km("personal"),
		drivingMin: trips.reduce((sum, trip) => sum + trip.durationMin, 0),
		trips: trips.length,
		maxSpeed: trips.reduce((max, trip) => Math.max(max, trip.maxSpeed), 0),
		// Also of a car whose tracker was moved meanwhile: only the trackers measure it
		restVoltage: device.kind === "phone" ? null : restVoltage(points, before!.time),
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

/**
 * Stores the past days not summarized yet, the last ones again and those that received late
 * points (daily_pending, marked by a trigger on the positions). Also of a vehicle whose tracker
 * was moved: its last days are still to be summarized. A device that fails, or not reached before a
 * stop of the server, keeps its mark for the next run; the other devices go on.
 */
export async function updateDailyStats (ctx: Context): Promise<void> {
	const { sql, config } = ctx;
	// Taken now: points arriving from here on mark their device again for the next run
	await sql`
		WITH taken AS (DELETE FROM daily_pending RETURNING device_id, since)
		INSERT INTO daily_running (device_id, since) SELECT device_id, since FROM taken
		ON CONFLICT (device_id) DO UPDATE SET since = LEAST(daily_running.since, excluded.since)`;
	const pending = new Map((await sql<{ device_id: number; since: Date }[]>`SELECT device_id, since FROM daily_running`)
		.map(row => [row.device_id, row.since]));
	const current = await today(sql, config.TIMEZONE);
	// The first point of every device over the months, on the compressed chunks: the only
	// statement of the job that reads more than a day. The days are then summarized one by one
	const devices = await sql.begin(async tx => {
		await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
		return tx<(Device & { last: string | null; first: string | null })[]>`
			SELECT d.id, d.kind,
				(SELECT to_char(max(day), 'YYYY-MM-DD') FROM daily_stats WHERE device_id = d.id) AS last,
				(SELECT to_char(min(time) AT TIME ZONE ${config.TIMEZONE}, 'YYYY-MM-DD') FROM positions
					WHERE device_id = d.id AND time > now() - ${`${BACKFILL_DAYS} days`}::interval) AS first
			FROM devices d WHERE EXISTS (SELECT 1 FROM device_users WHERE device_id = d.id)`;
	});
	// Nothing to summarize for the marks of the devices without an owner
	const known = devices.map(device => device.id);
	await sql`DELETE FROM daily_running WHERE device_id <> ALL (${known}::int[])`;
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
			if (since) await sql`DELETE FROM daily_running WHERE device_id = ${device.id}`;
		} catch (error) {
			ctx.log.error({ err: error, deviceId: device.id }, "Daily statistics not updated");
		}
	}
	for (const kind of ["tracker", "vehicle", "phone"] as const) {
		await sql.begin(async tx => {
			const [row] = await tx<{ oldest: string }[]>`SELECT to_char(now()::date - ${KEEP_DAYS[kind]}::int, 'YYYY-MM-DD') AS oldest`;
			// The km of the days removed stay in the odometer
			await tx`
				UPDATE devices d SET odometer_day = ${row!.oldest}::date, odometer_base = odometer_base + COALESCE((
					SELECT sum(distance_km) FROM daily_stats s WHERE s.device_id = d.id AND s.day >= d.odometer_day AND s.day < ${row!.oldest}::date), 0)
				WHERE kind = ${kind} AND odometer_base IS NOT NULL AND odometer_day < ${row!.oldest}::date`;
			await tx`DELETE FROM daily_stats WHERE day < ${row!.oldest}::date AND device_id IN (SELECT id FROM devices WHERE kind = ${kind})`;
		});
	}
}

/** The last days before today not stored yet (after midnight, until the job of the hour), from a day on */
export async function missingDays (sql: Sql, timeZone: string, device: Device, from: string, current: string, last = current): Promise<DayStats[]> {
	const days = await sql<{ day: string }[]>`
		SELECT to_char(d.day, 'YYYY-MM-DD') AS day FROM generate_series(${current}::date - 2, ${current}::date - 1, interval '1 day') AS d (day)
		WHERE d.day >= ${from}::date AND d.day <= ${last}::date
			AND NOT EXISTS (SELECT 1 FROM daily_stats s WHERE s.device_id = ${device.id} AND s.day = d.day::date)
			AND EXISTS (SELECT 1 FROM positions p WHERE p.device_id = ${device.id} AND p.time >= d.day::timestamp AT TIME ZONE ${timeZone}
				AND p.time < (d.day::timestamp + interval '1 day') AT TIME ZONE ${timeZone})
		ORDER BY d.day`;
	const stats: DayStats[] = [];
	for (const { day } of days) stats.push(await computeDay(sql, timeZone, device, day));
	return stats;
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
	const missing = await missingDays(sql, timeZone, device, from, current, last);
	const days = missing.length ? [...rows, ...missing].sort((a, b) => a.day.localeCompare(b.day)) : rows;
	return from <= current && last >= current ? [...days, await computeDay(sql, timeZone, device, current)] : days;
}

/** Recomputes a past day after a change of the trip log */
export async function refreshDay (sql: Sql, timeZone: string, device: Device, day: string): Promise<void> {
	if (day < await today(sql, timeZone)) await storeDay(sql, device.id, await computeDay(sql, timeZone, device, day));
}
