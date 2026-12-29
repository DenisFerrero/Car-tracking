import type { Context } from "../context.ts";
import type { Sql, Tx } from "../db.ts";
import { COMMAND, FEATURE, RESULT, STATUS } from "../protocol/protocol.ts";
import { distanceMeters } from "./analytics.ts";
import { eachOf } from "./each.ts";

// A stolen car. The owner declares it: the tracker gets the THEFT command (a position more often
// also while parked, no pause of the anti-theft) and keeps it until "car found". The command ends
// by itself after THEFT_SECONDS, so it's renewed; a tracker started again has forgotten it, its
// HELLO tells (FEATURE.THEFT_ACTIVE). An older firmware doesn't know the command: it gets the
// live tracking instead, and the app says to update it.
//
// A car carried away without its engine (tow truck, lorry) is recognized here, from the points of
// an alarm far from the place where it was parked.

export const THEFT_SECONDS = 7 * 86400;
const RENEW_BEFORE = 2 * 86400;
/** Older firmware: live tracking, renewed every day */
const LIVE_SECONDS = 2 * 86400;
const LIVE_RENEW_BEFORE = 86400;

/** From the parking place, as TOW_DISTANCE_METERS of the firmware; the point before it confirms */
const TOWED_METERS = 500;
const TOWED_CONFIRM_METERS = 250;

/** Points of a route at most: link and report */
export const MAX_TRACK_POINTS = 2000;

/** waiting: the tracker hasn't confirmed yet (it sleeps, or no network); outdated: its firmware can't */
export type TheftState = "waiting" | "active" | "outdated";

interface TheftRow {
	id: string;
	device_id: number;
	started_at: Date;
	since: Date;
	features: number;
	confirmed: boolean;
}

export interface Theft {
	id: number;
	startedAt: Date;
	since: Date;
	state: TheftState;
}

const present = (row: TheftRow): Theft => ({
	id: Number(row.id),
	startedAt: row.started_at,
	since: row.since,
	state: !(row.features & FEATURE.THEFT) ? "outdated" : row.confirmed ? "active" : "waiting"
});

/** Open thefts of these vehicles */
export async function openThefts (sql: Sql | Tx, deviceIds: number[]): Promise<Map<number, Theft>> {
	if (deviceIds.length === 0) return new Map();
	const rows = await sql<TheftRow[]>`
		SELECT t.id, t.device_id, t.started_at, t.since, d.features, EXISTS (
			SELECT 1 FROM commands c, jsonb_array_elements(c.payload) AS item
			WHERE c.device_id = t.device_id AND c.result = ${RESULT.OK} AND c.created_at >= t.started_at
				AND (item ->> 'id')::int = ${COMMAND.THEFT} AND (item ->> 'until')::bigint > extract(epoch FROM now())) AS confirmed
		FROM thefts t JOIN devices d ON d.id = t.device_id WHERE t.device_id = ANY (${deviceIds}::int[]) AND t.ended_at IS NULL`;
	return new Map(rows.map(row => [row.device_id, present(row)]));
}

export async function openTheft (sql: Sql | Tx, deviceId: number): Promise<Theft | null> {
	return (await openThefts(sql, [deviceId])).get(deviceId) ?? null;
}

/** The open apps of the owner: only theirs, the viewers aren't told */
export async function announceTheft (ctx: Pick<Context, "sql" | "hub">, deviceId: number): Promise<void> {
	ctx.hub.toDevice(deviceId, { type: "theft", deviceId, theft: await openTheft(ctx.sql, deviceId) });
}

/** A command of this kind sent or to be sent, valid for longer than `left` seconds */
async function commanded (sql: Sql, deviceId: number, command: number, left: number, after: Date): Promise<boolean> {
	const [found] = await sql`
		SELECT 1 FROM commands c, jsonb_array_elements(c.payload) AS item
		WHERE c.device_id = ${deviceId} AND NOT c.superseded AND (c.result IS NULL OR c.result = ${RESULT.OK}) AND c.created_at >= ${after}
			AND (item ->> 'id')::int = ${command} AND (item ->> 'until')::bigint > extract(epoch FROM now()) + ${left}
		LIMIT 1`;
	return found !== undefined;
}

/** The command that follows a stolen car, unless the tracker has it for long enough */
async function follow (ctx: Context, deviceId: number, theft: Theft): Promise<void> {
	if (theft.state === "outdated") {
		if (!await commanded(ctx.sql, deviceId, COMMAND.LIVE, LIVE_RENEW_BEFORE, theft.startedAt)) await ctx.commands.create(deviceId, "live", LIVE_SECONDS, null);
	} else if (!await commanded(ctx.sql, deviceId, COMMAND.THEFT, RENEW_BEFORE, theft.startedAt)) {
		await ctx.commands.create(deviceId, "theft", THEFT_SECONDS, null);
	}
}

/**
 * When the last activity of the car began: the last parked point before it moved, in the last day.
 * A car taken while the owner sleeps moved hours before they find out
 */
async function likelySince (sql: Sql, deviceId: number): Promise<Date> {
	const [row] = await sql<{ since: Date | null }[]>`
		SELECT (SELECT p.time FROM positions p WHERE p.device_id = ${deviceId} AND p.time < m.time AND p.time > now() - interval '3 days'
			AND p.status IN (${STATUS.ENGINE_OFF}, ${STATUS.HEARTBEAT}) ORDER BY p.time DESC LIMIT 1) AS since
		FROM (SELECT time FROM positions WHERE device_id = ${deviceId} AND time > now() - interval '1 day'
			AND status IN (${STATUS.MOVING}, ${STATUS.ALARM}) ORDER BY time DESC LIMIT 1) m`;
	return row?.since ?? new Date();
}

/** The car is stolen; null: it already was */
export async function startTheft (ctx: Context, deviceId: number, userId: number): Promise<Theft | null> {
	const since = await likelySince(ctx.sql, deviceId);
	const [row] = await ctx.sql`
		INSERT INTO thefts (device_id, user_id, since) VALUES (${deviceId}, ${userId}, ${since})
		ON CONFLICT (device_id) WHERE ended_at IS NULL DO NOTHING RETURNING id`;
	const theft = await openTheft(ctx.sql, deviceId);
	if (!row || !theft) return null;
	await follow(ctx, deviceId, theft);
	await announceTheft(ctx, deviceId);
	return theft;
}

/** Car found: its links end and the tracker goes back to its pace; false: it wasn't stolen */
export async function endTheft (ctx: Context, deviceId: number, userId: number): Promise<boolean> {
	const theft = await openTheft(ctx.sql, deviceId);
	const ended = await ctx.sql.begin(async tx => {
		const [row] = await tx<{ id: string }[]>`UPDATE thefts SET ended_at = now() WHERE device_id = ${deviceId} AND ended_at IS NULL RETURNING id`;
		if (row) await tx`UPDATE live_links SET revoked_at = now() WHERE theft_id = ${row.id} AND revoked_at IS NULL`;
		return row !== undefined;
	});
	if (!ended) return false;
	await ctx.commands.create(deviceId, theft?.state === "outdated" ? "live" : "theft", 0, userId);
	await announceTheft(ctx, deviceId);
	return true;
}

/** A tracker connected: what it does and what it should. Before its pending commands leave */
export async function checkTheftMode (ctx: Context, deviceId: number, features: number): Promise<void> {
	if (!(features & FEATURE.THEFT)) return;
	const active = (features & FEATURE.THEFT_ACTIVE) !== 0;
	const theft = await openTheft(ctx.sql, deviceId);
	if (active === (theft !== null)) return;
	const [waiting] = await ctx.sql`
		SELECT 1 FROM commands c, jsonb_array_elements(c.payload) AS item
		WHERE c.device_id = ${deviceId} AND NOT c.superseded AND c.result IS NULL AND (item ->> 'id')::int = ${COMMAND.THEFT} LIMIT 1`;
	if (!waiting) await ctx.commands.create(deviceId, "theft", theft ? THEFT_SECONDS : 0, null);
}

/** Job: the commands of the stolen cars renewed before they end */
export async function renewThefts (ctx: Context): Promise<void> {
	const open = await ctx.sql<{ device_id: number }[]>`SELECT device_id FROM thefts WHERE ended_at IS NULL`;
	const thefts = await openThefts(ctx.sql, open.map(row => row.device_id));
	await eachOf(thefts, ([deviceId, theft]) => follow(ctx, deviceId, theft));
}

interface Located {
	time: Date;
	lat: number | null;
	lon: number | null;
	status: number;
	stale: boolean;
}

/**
 * Points of an alarm far from where the car was parked: carried away. Two points in a row, a wrong
 * fix is not a theft; told once until the car is parked somewhere else. Not after a trip: the
 * alarm of a crash is far from the parking too
 */
export async function detectTowed (ctx: Context, deviceId: number, rows: Located[]): Promise<void> {
	const points = rows.filter(row => row.status === STATUS.ALARM && row.lat !== null && !row.stale).sort((a, b) => a.time.getTime() - b.time.getTime());
	const [first] = points;
	if (!first) return;
	const { sql } = ctx;
	const [parked] = await sql<{ time: Date; lat: number; lon: number; towed: boolean }[]>`
		SELECT p.time, p.lat, p.lon, COALESCE((SELECT towed_at > p.time FROM devices WHERE id = ${deviceId}), false) AS towed
		FROM positions p WHERE p.device_id = ${deviceId} AND p.time < ${first.time} AND p.time > ${first.time}::timestamptz - interval '60 days'
			AND p.status IN (${STATUS.ENGINE_OFF}, ${STATUS.HEARTBEAT}) AND p.lat IS NOT NULL AND NOT p.stale
			AND NOT EXISTS (SELECT 1 FROM positions m WHERE m.device_id = ${deviceId} AND m.time > p.time AND m.time < ${first.time} AND m.status = ${STATUS.MOVING})
		ORDER BY p.time DESC LIMIT 1`;
	if (!parked || parked.towed) return;
	const away = (point: { lat: number | null; lon: number | null }) => distanceMeters(parked.lat, parked.lon, point.lat!, point.lon!);
	const far = points.find(point => away(point) >= TOWED_METERS);
	if (!far) return;
	const [before] = await sql<{ lat: number; lon: number }[]>`
		SELECT lat, lon FROM positions WHERE device_id = ${deviceId} AND time > ${parked.time} AND time < ${far.time}
			AND status = ${STATUS.ALARM} AND lat IS NOT NULL AND NOT stale ORDER BY time DESC LIMIT 1`;
	if (!before || away(before) < TOWED_CONFIRM_METERS) return;
	await ctx.notifier.together(async (tx, notifier) => {
		const [told] = await tx`
			UPDATE devices SET towed_at = ${far.time} WHERE id = ${deviceId} AND (towed_at IS NULL OR towed_at <= ${parked.time}) RETURNING id`;
		if (told) await notifier.notifyDevice(deviceId, "towed", far.time, { lat: far.lat, lon: far.lon });
	});
}

export interface TheftPoint {
	time: Date;
	lat: number;
	lon: number;
	speed: number | null;
}

/** Route from a time on, thinned to MAX_TRACK_POINTS; after: only what came later (page already open) */
export async function theftTrack (sql: Sql, deviceId: number, since: Date, until: Date | null = null, after: Date | null = null): Promise<TheftPoint[]> {
	return sql<TheftPoint[]>`
		WITH points AS (
			SELECT time, lat, lon, CASE WHEN status = ${STATUS.MOVING} THEN speed END AS speed,
				row_number() OVER (ORDER BY time) AS n, count(*) OVER () AS total
			FROM positions WHERE device_id = ${deviceId} AND time >= ${since} AND lat IS NOT NULL AND NOT stale
				${until ? sql`AND time <= ${until}` : sql``} ${after ? sql`AND time > ${after}` : sql``})
		SELECT time, lat, lon, speed FROM points
		WHERE n = 1 OR n = total OR n % ceil(total / ${MAX_TRACK_POINTS}::numeric)::bigint = 0 ORDER BY time`;
}
