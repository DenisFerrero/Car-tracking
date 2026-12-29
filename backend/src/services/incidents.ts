import type { Context } from "../context.ts";
import type { Sql, Tx } from "../db.ts";
import type { NotificationKind } from "../i18n.ts";
import { canSee } from "./access.ts";
import { eachOf } from "./each.ts";
import { deviceName } from "./notifier.ts";

// Alarms that wait for an answer. An alarm told to the owner opens an incident, in the
// transaction of its notification; the next alarms of the vehicle join it. Without a "seen it"
// the same notification arrives again after REPEAT_AFTER_MS, and after ESCALATE_AFTER_MS the
// person chosen by the owner among the ones who see the vehicle (alarm_contact) is told. Who
// answers first closes it: the other phones of the owner stop, the others learn who it was.

export const REPEAT_AFTER_MS = 3 * 60e3;
export const ESCALATE_AFTER_MS = 6 * 60e3;
/** Alarms within this time from the "seen it" belong to what has just been seen */
const SEEN_JOIN_MS = 10 * 60e3;
/** An alarm told this late (tracker without a network) is not urgent any more: nobody is chased */
const FRESH_MS = 3600e3;
/** Nobody answered at all: no longer shown as in progress */
const EXPIRE_AFTER = "24 hours";
const KEEP = "30 days";

/** Kinds that wait for an answer; the motion only when the owner wants it */
const INCIDENT_KINDS = new Set<NotificationKind>(["car_alarm", "crash", "tilt", "power_lost", "silence", "towed", "motion"]);
/** They say something new also just after a "seen it" */
const ALWAYS_NEW = new Set<NotificationKind>(["silence", "crash", "towed"]);

interface IncidentRow {
	id: string;
	device_id: number;
	user_id: number;
	kind: NotificationKind;
	last_kind: NotificationKind;
	happened_at: Date;
	last_at: Date;
	escalated_at: Date | null;
	contact_id: number | null;
}

export const presentIncident = (row: IncidentRow) => ({
	id: Number(row.id),
	kind: row.last_kind,
	since: row.happened_at,
	at: row.last_at,
	contactTold: row.escalated_at !== null
});
export type Incident = ReturnType<typeof presentIncident>;

/** With the transaction of a notification for the owner: the incident it belongs to, null when it needs no answer */
export async function openIncident (tx: Tx, deviceId: number, userId: number, kind: NotificationKind, at: Date): Promise<number | null> {
	if (!INCIDENT_KINDS.has(kind) || Date.now() - at.getTime() > FRESH_MS) return null;
	// One at a time per vehicle: two alarms together open one incident
	const [owner] = await tx<{ alarm_motion: boolean }[]>`
		SELECT alarm_motion FROM device_users WHERE device_id = ${deviceId} AND user_id = ${userId} AND role = 'owner' FOR UPDATE`;
	if (!owner) return null;
	const [open] = await tx<{ id: string }[]>`
		UPDATE alarm_incidents SET last_kind = CASE WHEN last_at <= ${at} THEN ${kind} ELSE last_kind END, last_at = GREATEST(last_at, ${at})
		WHERE device_id = ${deviceId} AND closed_at IS NULL RETURNING id`;
	if (open) return Number(open.id);
	if (kind === "motion" && !owner.alarm_motion) return null;
	if (!ALWAYS_NEW.has(kind)) {
		const [seen] = await tx`
			SELECT 1 FROM alarm_incidents WHERE device_id = ${deviceId} AND closed_as = 'seen'
				AND closed_at > now() - ${`${SEEN_JOIN_MS} milliseconds`}::interval LIMIT 1`;
		if (seen) return null;
	}
	const [created] = await tx<{ id: string }[]>`
		INSERT INTO alarm_incidents (device_id, user_id, kind, last_kind, happened_at, last_at)
		VALUES (${deviceId}, ${userId}, ${kind}, ${kind}, ${at}, ${at}) RETURNING id`;
	return Number(created!.id);
}

/** Open incidents a user sees: of the own vehicles, and the ones told to them as contact */
export async function openIncidents (sql: Sql, userId: number, deviceIds: number[]): Promise<Map<number, Incident>> {
	if (deviceIds.length === 0) return new Map();
	const rows = await sql<IncidentRow[]>`
		SELECT i.* FROM alarm_incidents i JOIN device_users du ON du.device_id = i.device_id AND du.user_id = ${userId}
		WHERE i.device_id = ANY (${deviceIds}::int[]) AND i.closed_at IS NULL AND (du.role = 'owner' OR i.contact_id = ${userId})`;
	return new Map(rows.map(row => [row.device_id, presentIncident(row)]));
}

/** The contact it was told to, while they still see the vehicle */
const seeingContact = (sql: Sql | Tx) => sql`(SELECT du.user_id FROM device_users du
	WHERE du.device_id = i.device_id AND du.user_id = i.contact_id AND (du.expires_at IS NULL OR du.expires_at > now()))`;

/** The open apps of the owner, and of the contact once told */
export async function announceIncident (ctx: Pick<Context, "sql" | "hub">, incidentId: number): Promise<void> {
	const [row] = await ctx.sql<(IncidentRow & { closed_at: Date | null; contact: number | null })[]>`
		SELECT i.*, ${seeingContact(ctx.sql)} AS contact FROM alarm_incidents i WHERE i.id = ${incidentId}`;
	if (!row) return;
	const event = { type: "incident", deviceId: row.device_id, id: Number(row.id), incident: row.closed_at ? null : presentIncident(row) };
	ctx.hub.toUser(row.user_id, event);
	if (row.contact !== null) ctx.hub.toUser(row.contact, event);
}

/** Closes an incident. seen: by the owner or the contact; back: the tracker is there again, nothing happened */
async function close (ctx: Context, incidentId: number, as: "seen" | "back", userId: number | null): Promise<boolean> {
	const closed = await ctx.notifier.together(async (tx, notifier) => {
		const [row] = await tx<(IncidentRow & { name: string; imei: string | null; by: string | null; contact: number | null })[]>`
			UPDATE alarm_incidents i SET closed_at = now(), closed_as = ${as}, seen_by = ${userId}
			FROM devices d WHERE d.id = i.device_id AND i.id = ${incidentId} AND i.closed_at IS NULL
			RETURNING i.*, d.name, d.imei, (SELECT name FROM users WHERE id = ${userId}) AS by, ${seeingContact(tx)} AS contact`;
		if (!row) return null;
		// What is still on its way would ring after the answer
		await tx`DELETE FROM push_queue q USING notifications n WHERE n.id = q.notification_id AND n.incident_id = ${incidentId}`;
		// The owner learns that the contact answered, the contact that nothing is needed any more
		const others = [row.user_id, ...(row.contact !== null ? [row.contact] : [])].filter(id => id !== userId);
		for (const other of others) {
			if (as === "seen") await notifier.notifySeen(other, row.device_id, { device: deviceName(row), by: row.by ?? "", alarm: row.last_kind });
			else if (other === row.contact) await notifier.notifyBack(other, row.device_id, deviceName(row));
		}
		return row;
	});
	if (!closed) return false;
	await announceIncident(ctx, incidentId);
	// Off the phones where it still rings. It doesn't hold up who answered
	void ctx.push.dismiss(incidentId, closed.device_id);
	return true;
}

export const seeIncident = (ctx: Context, incidentId: number, userId: number) => close(ctx, incidentId, "seen", userId);

/** The open incident of a vehicle, seen by its owner through another action (antitheft paused) */
export async function seeDevice (ctx: Context, deviceId: number, userId: number): Promise<void> {
	const [open] = await ctx.sql<{ id: string }[]>`SELECT id FROM alarm_incidents WHERE device_id = ${deviceId} AND closed_at IS NULL`;
	if (open) await seeIncident(ctx, Number(open.id), userId);
}

/** A silence explained: its incident ends, unless another alarm joined it */
export async function endSilence (ctx: Context, deviceId: number): Promise<void> {
	const [open] = await ctx.sql<{ id: string }[]>`
		SELECT id FROM alarm_incidents WHERE device_id = ${deviceId} AND closed_at IS NULL AND kind = 'silence' AND last_kind = 'silence'`;
	if (open) await close(ctx, Number(open.id), "back", null);
}

/** Tracker moved, removed or released: nobody has to answer any more */
export async function dropIncidents (tx: Tx, deviceId: number): Promise<void> {
	await tx`UPDATE alarm_incidents SET closed_at = now(), closed_as = 'removed' WHERE device_id = ${deviceId} AND closed_at IS NULL`;
	await tx`UPDATE silences SET ended_at = now() WHERE device_id = ${deviceId} AND ended_at IS NULL`;
}

/** Job: the alarms without an answer told again to the owner, then to the contact */
export async function runIncidents (ctx: Context): Promise<void> {
	const { sql } = ctx;
	const errors: unknown[] = [];
	const failed = (error: unknown) => errors.push(error);
	const waited = (ms: number) => sql`i.opened_at <= now() - ${`${ms} milliseconds`}::interval`;

	const silent = await sql<{ id: string }[]>`
		SELECT i.id FROM alarm_incidents i JOIN device_users du ON du.device_id = i.device_id AND du.user_id = i.user_id AND du.alarm_repeat
		WHERE i.closed_at IS NULL AND i.repeated_at IS NULL AND ${waited(REPEAT_AFTER_MS)}`;
	await eachOf(silent, async ({ id }) => {
		const userId = await sql.begin(async tx => {
			const [row] = await tx<{ user_id: number }[]>`
				UPDATE alarm_incidents SET repeated_at = now() WHERE id = ${id} AND closed_at IS NULL AND repeated_at IS NULL RETURNING user_id`;
			if (!row) return null;
			// The last one of the incident, not a new line in the inbox
			const [last] = await tx<{ id: string }[]>`
				SELECT id FROM notifications WHERE incident_id = ${id} AND user_id = ${row.user_id} ORDER BY id DESC LIMIT 1`;
			if (last) await ctx.push.enqueueAgain(tx, row.user_id, Number(last.id));
			return row.user_id;
		});
		if (userId !== null) ctx.push.flush(userId);
	}).catch(failed);

	const unanswered = await sql<{ id: string }[]>`
		SELECT i.id FROM alarm_incidents i WHERE i.closed_at IS NULL AND i.escalated_at IS NULL AND ${waited(ESCALATE_AFTER_MS)}
			AND EXISTS (SELECT 1 FROM device_users du WHERE du.device_id = i.device_id AND du.alarm_contact AND (du.expires_at IS NULL OR du.expires_at > now()))`;
	await eachOf(unanswered, async ({ id }) => {
		const told = await ctx.notifier.together(async (tx, notifier) => {
			const [row] = await tx<(IncidentRow & { contact: number; since: Date; name: string; imei: string | null; owner: string })[]>`
				SELECT i.*, du.user_id AS contact, du.created_at AS since, d.name, d.imei, o.name AS owner
				FROM alarm_incidents i JOIN devices d ON d.id = i.device_id JOIN users o ON o.id = i.user_id
				JOIN device_users du ON du.device_id = i.device_id AND du.alarm_contact AND du.role = 'viewer'
					AND (du.expires_at IS NULL OR du.expires_at > now())
				JOIN users u ON u.id = du.user_id AND NOT u.disabled
				WHERE i.id = ${id} AND i.closed_at IS NULL AND i.escalated_at IS NULL FOR UPDATE OF i`;
			// Before the share: not theirs to see
			if (!row || !canSee({ role: "viewer", since: row.since }, row.last_at)) return false;
			await tx`UPDATE alarm_incidents SET escalated_at = now(), contact_id = ${row.contact} WHERE id = ${id}`;
			await notifier.notifyContact(row.contact, row.device_id, Number(id), { device: deviceName(row), by: row.owner, alarm: row.last_kind }, row.last_at);
			return true;
		});
		if (told) await announceIncident(ctx, Number(id));
	}).catch(failed);

	const expired = await sql<{ id: string }[]>`
		UPDATE alarm_incidents SET closed_at = now(), closed_as = 'expired'
		WHERE closed_at IS NULL AND opened_at < now() - ${EXPIRE_AFTER}::interval RETURNING id`;
	await eachOf(expired, ({ id }) => announceIncident(ctx, Number(id))).catch(failed);
	await sql`DELETE FROM alarm_incidents WHERE closed_at < now() - ${KEEP}::interval`;
	if (errors.length > 0) throw errors[0];
}
