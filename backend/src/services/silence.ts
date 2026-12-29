import type { Context } from "../context.ts";
import { lockCount } from "../db.ts";
import type { Sql, Tx } from "../db.ts";
import { ALARM_EVENTS, EVENT, STATUS } from "../protocol/protocol.ts";
import { badRequest } from "../http/errors.ts";
import { distanceMeters } from "./analytics.ts";
import { eachOf } from "./each.ts";
import { endSilence } from "./incidents.ts";

// Trackers that go silent when they shouldn't: a jammer, an antenna or a supply cut. A parked
// tracker sleeps for hours and says nothing (the notice of OFFLINE_AFTER_HOURS is for it), but
// one that was driving, or was sending an alarm, has to go on. Two cases:
//  - trip: the last point is moving, then nothing for SILENCE_TRIP_MINUTES (the end of a trip
//    has its own point, the engine off);
//  - alarm: the connection fell during an alarm, without the close the firmware sends before
//    sleeping, and doesn't come back for SILENCE_ALARM_MINUTES.
//
// Garages and tunnels look the same. When the tracker is back and the points it kept show an
// ordinary trip, the place is learned (quiet_places) and the next trips that end there tell
// nothing; the owner can also choose it. A silence after an alarm is always told.

const QUIET_RADIUS_M = 300;
export const MAX_QUIET_PLACES = 50;
/** Back since this long: the points kept by the tracker have arrived */
const SETTLE = "2 minutes";
const KEEP = "90 days";
/** Events that make a trip not ordinary: a car battery running low is not one of them */
const SUSPICIOUS = ALARM_EVENTS & ~(EVENT.LOW_BATTERY | EVENT.CAR_ALARM_END);

interface Candidate {
	id: number;
	imei: string;
	last_seen_at: Date;
	link_lost_at: Date | null;
	time: Date;
	status: number;
}

/** Whether a tracker is connected now (src/tracker/gateway.ts) */
export interface Connections {
	isReady (imei: string): boolean;
}

/** startedAt: before it the server was down, a silence counts from there */
export async function runSilence (ctx: Context, trackers: Connections, startedAt: number, now = Date.now()): Promise<void> {
	const { sql, config } = ctx;
	const errors: unknown[] = [];
	const failed = (error: unknown) => errors.push(error);
	await findBack(ctx, trackers).catch(failed);

	// Longer than the notice of the tracker not reachable: that one tells it
	const candidates = await sql<Candidate[]>`
		SELECT d.id, d.imei, d.last_seen_at, d.link_lost_at, p.time, p.status FROM devices d CROSS JOIN LATERAL (
			SELECT time, status FROM positions WHERE device_id = d.id AND time > now() - interval '1 day' ORDER BY time DESC LIMIT 1) p
		WHERE d.kind = 'tracker' AND d.imei IS NOT NULL AND d.last_seen_at > now() - ${`${config.OFFLINE_AFTER_HOURS} hours`}::interval
			AND (p.status = ${STATUS.MOVING} OR d.link_lost_at IS NOT NULL)
			AND EXISTS (SELECT 1 FROM device_users WHERE device_id = d.id AND role = 'owner')
			AND NOT EXISTS (SELECT 1 FROM silences s WHERE s.device_id = d.id AND (s.ended_at IS NULL OR s.last_seen_at >= d.last_seen_at))`;
	await eachOf(candidates, async device => {
		if (trackers.isReady(device.imei)) return;
		const quietFor = (since: Date) => (now - Math.max(since.getTime(), startedAt)) / 60e3;
		const reason = device.link_lost_at !== null && quietFor(device.link_lost_at) >= config.SILENCE_ALARM_MINUTES ? "alarm"
			: device.status === STATUS.MOVING && quietFor(device.last_seen_at) >= config.SILENCE_TRIP_MINUTES ? "trip" : null;
		if (reason === null) return;
		await ctx.notifier.together(async (tx, notifier) => {
			// The last place with a fix, not older than the trip
			const [place] = await tx<{ lat: number; lon: number }[]>`
				SELECT lat, lon FROM positions WHERE device_id = ${device.id} AND NOT stale AND lat IS NOT NULL
					AND time > ${device.time}::timestamptz - interval '1 hour' ORDER BY time DESC LIMIT 1`;
			const quiet = reason === "trip" && place !== undefined && await isQuiet(tx, device.id, place);
			// The last contact copied by the database: a Date loses its microseconds, and the tracker
			// would look back at once. Nothing when it has written meanwhile
			const added = await tx`
				INSERT INTO silences (device_id, reason, since, lat, lon, last_seen_at, quiet)
				SELECT id, ${reason}, ${device.time}, ${place?.lat ?? null}, ${place?.lon ?? null}, last_seen_at, ${quiet} FROM devices
				WHERE id = ${device.id} AND date_trunc('milliseconds', last_seen_at) = ${device.last_seen_at}
				ON CONFLICT DO NOTHING`;
			if (added.count === 1 && !quiet) await notifier.notifyDevice(device.id, "silence", device.time, place, { after: reason });
		});
	}).catch(failed);

	await sql`DELETE FROM silences WHERE ended_at < now() - ${KEEP}::interval`;
	if (errors.length > 0) throw errors[0];
}

async function isQuiet (sql: Sql | Tx, deviceId: number, place: { lat: number; lon: number }): Promise<boolean> {
	const places = await sql<{ lat: number; lon: number }[]>`SELECT lat, lon FROM quiet_places WHERE device_id = ${deviceId}`;
	return places.some(item => distanceMeters(item.lat, item.lon, place.lat, place.lon) <= QUIET_RADIUS_M);
}

/** Silences whose tracker is back: what it did meanwhile says whether the place is an ordinary one */
async function findBack (ctx: Context, trackers: Connections): Promise<void> {
	const back = await ctx.sql<{ id: string; device_id: number; imei: string | null; reason: string; since: Date; told: boolean; lat: number | null; lon: number | null; quiet: boolean;
		created_at: Date; settled: boolean }[]>`
		SELECT s.id, s.device_id, d.imei, s.reason, s.since, s.lat, s.lon, s.quiet, s.created_at, d.last_seen_at < now() - ${SETTLE}::interval AS settled,
			EXISTS (SELECT 1 FROM notifications n WHERE n.device_id = s.device_id AND n.kind = 'online' AND n.created_at > s.created_at) AS told
		FROM silences s JOIN devices d ON d.id = s.device_id WHERE s.ended_at IS NULL AND d.last_seen_at > s.last_seen_at`;
	await eachOf(back, async silence => {
		// Still sending what it kept, unless it goes on for long (a trip in progress)
		const [meanwhile] = await ctx.sql<{ points: number; suspicious: boolean; after: boolean }[]>`
			SELECT count(*) FILTER (WHERE time <= ${silence.created_at})::int AS points,
				COALESCE(bool_or(events & ${SUSPICIOUS}::int <> 0 OR status = ${STATUS.ALARM}), false) AS suspicious,
				COALESCE(bool_or(time > ${silence.created_at}), false) AS after
			FROM positions WHERE device_id = ${silence.device_id} AND time > ${silence.since}`;
		const connected = silence.imei !== null && trackers.isReady(silence.imei);
		if (!silence.settled && !(connected && meanwhile!.after)) return;
		const ended = await ctx.sql`UPDATE silences SET ended_at = now() WHERE id = ${silence.id} AND ended_at IS NULL`;
		if (ended.count !== 1 || silence.quiet) return;
		const ordinary = silence.reason === "trip" && meanwhile!.points > 0 && !meanwhile!.suspicious;
		if (ordinary && silence.lat !== null && silence.lon !== null) {
			await addQuietPlace(ctx.sql, silence.device_id, { lat: silence.lat, lon: silence.lon }, true);
		}
		// Back with something wrong: the alarm still waits for an answer
		if (ordinary) await endSilence(ctx, silence.device_id);
		// After hours the connection itself has told it (src/tracker/gateway.ts)
		if (!silence.told) await ctx.notifier.notifyDevice(silence.device_id, "online", new Date());
	});
}

export async function quietPlaces (sql: Sql, deviceId: number) {
	return sql<{ id: number; lat: number; lon: number; learned: boolean; createdAt: Date }[]>`
		SELECT id, lat, lon, learned, created_at AS "createdAt" FROM quiet_places WHERE device_id = ${deviceId} ORDER BY id DESC`;
}

/** A place near one already there adds nothing. Learned ones: the oldest leaves its room to a new one */
export async function addQuietPlace (sql: Sql, deviceId: number, place: { lat: number; lon: number }, learned: boolean): Promise<void> {
	await sql.begin(async tx => {
		await lockCount(tx, deviceId);
		if (await isQuiet(tx, deviceId, place)) return;
		const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM quiet_places WHERE device_id = ${deviceId}`;
		if (count!.count >= MAX_QUIET_PLACES) {
			const removed = await tx`
				DELETE FROM quiet_places WHERE id = (SELECT id FROM quiet_places WHERE device_id = ${deviceId} AND learned ORDER BY id LIMIT 1)`;
			if (removed.count === 0) throw badRequest(`At most ${MAX_QUIET_PLACES} places`, "too_many_places");
		}
		await tx`INSERT INTO quiet_places (device_id, lat, lon, learned) VALUES (${deviceId}, ${place.lat}, ${place.lon}, ${learned})`;
	});
}

/** The last silence told of a vehicle, with its place: "it's normal here" */
export async function lastSilence (sql: Sql, deviceId: number) {
	const [row] = await sql<{ id: string; since: Date; reason: "trip" | "alarm"; lat: number | null; lon: number | null }[]>`
		SELECT id, since, reason, lat, lon FROM silences
		WHERE device_id = ${deviceId} AND NOT quiet AND created_at > now() - interval '30 days' ORDER BY created_at DESC LIMIT 1`;
	return row ?? null;
}
