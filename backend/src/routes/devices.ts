import type { FastifyInstance } from "fastify";
import type { DeviceKind } from "../services/access.ts";
import { z } from "zod";
import type { Context } from "../context.ts";
import { lockCount } from "../db.ts";
import { IMEI_PATTERN } from "../crypto/device.ts";
import { badRequest, conflict, notFound, parse } from "../http/errors.ts";
import { requireRecentLogin } from "../http/session.ts";
import { requireDevice, requireTracker, viewerPosition } from "../services/access.ts";
import type { Access, PositionRow } from "../services/access.ts";
import { releaseDevice } from "../services/accounts.ts";
import type { CommandType } from "../services/commands.ts";
import { openTheft, openThefts } from "../services/theft.ts";
import type { Theft } from "../services/theft.ts";
import { openIncidents, seeDevice } from "../services/incidents.ts";
import type { Incident } from "../services/incidents.ts";
import { KINDS, deviceName } from "../services/notifier.ts";
import { sameSchedule, scheduleSchema } from "../services/schedule.ts";
import type { Schedule } from "../services/schedule.ts";
import { EVENT, FEATURE } from "../protocol/protocol.ts";
import { clearFreeTracker, createVehicle, detachTracker, installations, moveTracker, ownVehicle, pairInVehicle, vehicleBody } from "../services/trackers.ts";

// Devices of the users. A tracker is added with the guided procedure of the app:
//  1. check: IMEI + pairing code of the label (or its QR code)
//  2. claim: the tracker becomes of the user, with name and color
//  3. the app waits for the first contact of the tracker (realtime event "registered")
// The pairing code proves the physical possession: knowing an IMEI is not enough.
// The tracker is paired in a new vehicle or in a vehicle of the user without a tracker,
// and can later move to another vehicle or be removed: the vehicle keeps its history
// (src/services/trackers.ts).
//
// The owner can share the position with friends (src/routes/friends.ts), until revoked or
// until a date: the viewers see position, speed and state, nothing else. Phones
// (src/routes/phones.ts) are devices too, without commands and alarms.

export const idParams = z.strictObject({ id: z.coerce.number().int().positive().max(2 ** 31 - 1) });
const vehicleId = z.number().int().positive().max(2 ** 31 - 1);
const userId = z.coerce.number().int().positive().max(2 ** 31 - 1);
const shareParams = idParams.extend({ userId });
const imei = z.string().trim().regex(IMEI_PATTERN, "15 digits");
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const name = z.string().trim().min(1).max(60);
/** As on the registration document; empty: not given */
const plate = z.string().trim().toUpperCase().max(12).regex(/^[\p{L}\p{N} -]*$/u);
const vin = z.string().trim().toUpperCase().regex(/^([A-HJ-NPR-Z0-9]{17})?$/, "17 letters and digits, without I, O and Q");

const MAX_SHARE_DAYS = 366;
const MAX_SHARES = 50;
/** A phone is connected while its positions keep coming */
const PHONE_ONLINE_MS = 10 * 60e3;
/** An alarm of the car without its end (tracker without power): no longer in progress after this */
const CAR_ALARM_MAX_MS = 3600e3;

/** End of a share: null = until revoked, otherwise between 1 minute and a year from now */
export const shareEnd = z.iso.datetime({ offset: true }).nullable().transform((value, context) => {
	if (value === null) return null;
	const date = new Date(value);
	const delta = date.getTime() - Date.now();
	if (delta < 60e3 || delta > MAX_SHARE_DAYS * 86400e3) {
		context.addIssue({ code: "custom", message: "between 1 minute and 1 year from now" });
		return z.NEVER;
	}
	return date;
});

interface DeviceRow {
	id: number;
	kind: DeviceKind;
	imei: string | null;
	name: string;
	color: string;
	manufacturer: string;
	model: string;
	revision: string;
	firmware: string;
	registered_at: Date | null;
	last_seen_at: Date | null;
	role: "owner" | "viewer";
	expires_at: Date | null;
	owner_name: string | null;
	battery: number | null;
	paused_until: Date | null;
	battery_alert: number | null;
	stop_alert_hours: number | null;
	speed_alert: number | null;
	usage_schedule: Schedule | null;
	archived_at: Date | null;
	features: number;
	plate: string;
	vin: string;
	car_alarm_since: Date | null;
	car_alarm_notify: boolean;
}

/** Tracker wired to the anti-theft of the car (FEATURE.CAR_ALARM in its HELLO) */
const carAlarmInput = (device: DeviceRow) => device.kind === "tracker" && (device.features & FEATURE.CAR_ALARM) !== 0;

/** The connections of the trackers (src/tracker/gateway.ts) */
export interface Trackers {
	isConnected (imei: string): boolean;
	disconnect (imei: string): void;
}

/** An active alert turned off, or made to speak less often: later, faster, in other hours */
function quieterAlerts (now: { stop: number | null; speed: number | null; schedule: Schedule | null; battery: number | null },
	next: { stopAlertHours?: number | null | undefined; speedAlert?: number | null | undefined; usageSchedule?: Schedule | null | undefined; batteryAlert?: number | null | undefined }): boolean {
	const above = (current: number | null, value: number | null | undefined) => current !== null && value !== undefined && (value === null || value > current);
	return above(now.stop, next.stopAlertHours) || above(now.speed, next.speedAlert) ||
		(now.battery !== null && next.batteryAlert !== undefined && (next.batteryAlert === null || next.batteryAlert < now.battery)) ||
		(now.schedule !== null && next.usageSchedule !== undefined && !sameSchedule(now.schedule, next.usageSchedule));
}

export function registerDeviceRoutes (app: FastifyInstance, ctx: Context, trackers: Trackers): void {
	const isConnected = (imei: string) => trackers.isConnected(imei);
	const { sql } = ctx;
	// Pairing codes have 40 bits: a strict limit makes guessing impossible
	const CLAIM_LIMIT = { rateLimit: { max: ctx.config.AUTH_RATE_LIMIT, timeWindow: "15 minutes" } };

	const latestPositions = async (ids: number[]) => {
		if (ids.length === 0) return new Map<number, PositionRow>();
		// One newest point per device (ordered scan of the chunks, stops at the first row): a
		// DISTINCT ON would read and decompress all the chunks of the period
		const rows = await sql<(PositionRow & { device_id: number })[]>`
			SELECT d.id AS device_id, p.* FROM unnest(${ids}::int[]) d (id) CROSS JOIN LATERAL (
				SELECT time, lat, lon, speed, altitude, satellites, signal, voltage, temperature, status, stale, events, accuracy
				FROM positions WHERE device_id = d.id AND time > now() - interval '60 days'
				ORDER BY time DESC LIMIT 1) p`;
		return new Map(rows.map(row => [row.device_id, row]));
	};

	/** Alarms of the car in the last 30 days: how many, the last one */
	const carAlarms = async (id: number) => {
		const [row] = await sql<{ count: number; last: Date | null }[]>`
			SELECT count(*)::int AS count, max(time) AS last FROM positions
			WHERE device_id = ${id} AND time > now() - interval '30 days' AND events & ${EVENT.CAR_ALARM} <> 0`;
		return { last30Days: row!.count, last: row!.last };
	};

	const connected = (device: DeviceRow) => device.imei !== null
		? isConnected(device.imei)
		: device.last_seen_at !== null && Date.now() - device.last_seen_at.getTime() < PHONE_ONLINE_MS;

	const present = (device: DeviceRow, position: PositionRow | undefined, incident: Incident | undefined, theft: Theft | undefined) => {
		const common = {
			id: device.id,
			kind: device.kind,
			name: deviceName(device),
			color: device.color,
			role: device.role,
			lastSeenAt: device.last_seen_at,
			connected: connected(device),
			// Alarm that waits for an answer: for the owner, and for the contact once told
			...(incident ? { incident } : {}),
			// Alerts of this user: long stop, speed and hours of the trips; low battery of a phone
			// shared with them
			stopAlertHours: device.stop_alert_hours,
			speedAlert: device.speed_alert,
			usageSchedule: device.usage_schedule,
			...(device.kind === "phone" && device.role === "viewer" ? { batteryAlert: device.battery_alert } : {}),
			// Phones: battery of the phone and pause chosen from its notification (friends too)
			...(device.kind === "phone" ? { battery: device.battery, pausedUntil: device.paused_until } : {}),
			// Trackers wired to the anti-theft of the car: alarm in progress (owner and viewers),
			// notification of the viewers (the owner can't turn it off)
			...(carAlarmInput(device) ? {
				carAlarmInput: true,
				carAlarmSince: device.car_alarm_since && Date.now() - device.car_alarm_since.getTime() < CAR_ALARM_MAX_MS ? device.car_alarm_since : null,
				...(device.role === "viewer" ? { carAlarmNotify: device.car_alarm_notify } : {})
			} : {})
		};
		if (device.role === "viewer") {
			return { ...common, shareExpiresAt: device.expires_at, ownerName: device.owner_name, lastPosition: position ? viewerPosition(position) : null };
		}
		return {
			...common,
			imei: device.imei ?? "",
			model: device.model,
			manufacturer: device.manufacturer,
			revision: device.revision,
			firmware: device.firmware,
			registeredAt: device.registered_at,
			archived: device.archived_at !== null,
			...(device.kind === "phone" ? {} : { plate: device.plate, vin: device.vin }),
			...(theft ? { theft } : {}),
			lastPosition: position ?? null
		};
	};

	const selectDevices = (userId: number, deviceId: number | null) => sql<DeviceRow[]>`
		SELECT d.*, du.role, du.expires_at, du.battery_alert, du.stop_alert_hours, du.speed_alert, du.usage_schedule, du.car_alarm_notify,
			(SELECT u.name FROM device_users o JOIN users u ON u.id = o.user_id WHERE o.device_id = d.id AND o.role = 'owner') AS owner_name
		FROM devices d JOIN device_users du ON du.device_id = d.id
		WHERE du.user_id = ${userId} AND (du.expires_at IS NULL OR du.expires_at > now())
			${deviceId === null ? sql`` : sql`AND d.id = ${deviceId}`}
		ORDER BY du.role, d.name, d.id`;

	app.get("/api/devices", async (request) => {
		const devices = await selectDevices(request.auth!.user.id, null);
		const ids = devices.map(device => device.id);
		const [positions, incidents, thefts] = await Promise.all([latestPositions(ids), openIncidents(sql, request.auth!.user.id, ids), openThefts(sql, ids)]);
		return devices.map(device => present(device, positions.get(device.id), incidents.get(device.id), thefts.get(device.id)));
	});

	app.get("/api/devices/:id", async (request) => {
		const { id } = parse(idParams, request.params);
		const access = await requireDevice(sql, request.auth!.user, id);
		const [device] = await selectDevices(request.auth!.user.id, id);
		const [positions, incidents, thefts] = await Promise.all([latestPositions([id]), openIncidents(sql, request.auth!.user.id, [id]), openThefts(sql, [id])]);
		const detail = present(device!, positions.get(id), incidents.get(id), thefts.get(id));
		if (access.role !== "owner" || access.kind === "phone") return detail;
		const history = { installations: await installations(sql, id) };
		if (access.kind !== "tracker") return { ...detail, ...history };
		return { ...detail, ...history, ...(await ctx.commands.state(id)), ...(carAlarmInput(device!) ? { carAlarms: await carAlarms(id) } : {}) };
	});

	/** Its tracker is the only thing that tells where it is: first "car found" */
	const notStolen = async (id: number) => {
		if (await openTheft(sql, id)) throw conflict("The car is declared stolen", "theft_active");
	};

	// --- Guided procedure
	app.post("/api/devices/claim/check", { config: CLAIM_LIMIT }, async (request) => {
		const body = parse(z.strictObject({ imei, code: z.string().max(20) }), request.body);
		if (!ctx.secrets.verifyPairingCode(body.imei, body.code)) {
			throw badRequest("Wrong IMEI or pairing code", "invalid_pairing");
		}
		const [device] = await sql<{ registered_at: Date | null; owner: number | null }[]>`
			SELECT d.registered_at, (SELECT user_id FROM device_users WHERE device_id = d.id AND role = 'owner') AS owner
			FROM devices d WHERE d.imei = ${body.imei}`;
		return {
			valid: true,
			// Already sent its first HELLO
			registered: Boolean(device?.registered_at),
			// Owned by somebody else: the owner must release it first
			available: !device || device.owner === null,
			mine: device?.owner === request.auth!.user.id
		};
	});

	app.post("/api/devices/claim", { config: CLAIM_LIMIT }, async (request) => {
		// A new vehicle (name and color) or a vehicle of the user without a tracker
		const body = parse(z.strictObject({ imei, code: z.string().max(20), name: name.optional(), color: color.default("#1E88E5"), vehicleId: vehicleId.optional() })
			.refine(value => (value.name === undefined) !== (value.vehicleId === undefined), "name of a new vehicle or vehicleId"), request.body);
		if (!ctx.secrets.verifyPairingCode(body.imei, body.code)) {
			throw badRequest("Wrong IMEI or pairing code", "invalid_pairing");
		}
		const userId = request.auth!.user.id;
		const deviceId = await sql.begin(async tx => {
			// The device may not exist yet: the procedure can start before the first power on
			const [device] = await tx<{ id: number }[]>`
				INSERT INTO devices (imei, name, color) VALUES (${body.imei}, ${body.name ?? ""}, ${body.color})
				ON CONFLICT (imei) DO UPDATE SET imei = excluded.imei RETURNING id`;
			const [owner] = await tx`SELECT 1 FROM device_users WHERE device_id = ${device!.id} AND role = 'owner' FOR UPDATE`;
			if (owner) throw conflict("The tracker belongs to another account", "already_claimed");
			if (body.vehicleId !== undefined) {
				await ownVehicle(tx, userId, body.vehicleId);
				await pairInVehicle(tx, device!.id, body.vehicleId);
				return body.vehicleId;
			}
			await clearFreeTracker(tx, device!.id);
			await tx`UPDATE devices SET name = ${body.name!}, color = ${body.color} WHERE id = ${device!.id}`;
			await tx`
				INSERT INTO device_users (device_id, user_id, role) VALUES (${device!.id}, ${userId}, 'owner')
				ON CONFLICT (device_id, user_id) DO UPDATE SET role = 'owner', expires_at = NULL`;
			await tx`INSERT INTO tracker_installations (imei, vehicle_id) VALUES (${body.imei}, ${device!.id})`;
			return device!.id;
		});
		if (body.vehicleId !== undefined) {
			// Connected already: it gets the id of the vehicle with its next ACK
			trackers.disconnect(body.imei);
			await ctx.hub.devicesChanged([deviceId]);
		}
		await ctx.hub.refreshUser(userId);
		request.log.info({ deviceId, userId }, "Device claimed");
		const [device] = await sql<{ registered_at: Date | null }[]>`SELECT registered_at FROM devices WHERE id = ${deviceId}`;
		// A pause of the antitheft set by who had it before (one never connected has none)
		if (device!.registered_at) await ctx.commands.create(deviceId, "antitheft", 0, userId);
		return { id: deviceId, registered: Boolean(device!.registered_at) };
	});

	// --- Settings of the owner
	app.patch("/api/devices/:id", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({ name: name.optional(), color: color.optional(), archived: z.boolean().optional(), plate: plate.optional(), vin: vin.optional() }), request.body);
		const access = await requireDevice(sql, request.auth!.user, id, "owner");
		// Archived: vehicles without a tracker kept for their history, hidden from the map
		if (body.archived !== undefined && access.kind !== "vehicle") throw badRequest("Only vehicles without a tracker", "not_archivable");
		if ((body.plate !== undefined || body.vin !== undefined) && access.kind === "phone") throw badRequest("Only for vehicles", "not_a_vehicle");
		if (body.plate !== undefined) await sql`UPDATE devices SET plate = ${body.plate} WHERE id = ${id}`;
		if (body.vin !== undefined) await sql`UPDATE devices SET vin = ${body.vin} WHERE id = ${id}`;
		if (body.name !== undefined) await sql`UPDATE devices SET name = ${body.name} WHERE id = ${id}`;
		if (body.color !== undefined) await sql`UPDATE devices SET color = ${body.color} WHERE id = ${id}`;
		if (body.archived !== undefined) await sql`UPDATE devices SET archived_at = ${body.archived ? new Date() : null} WHERE id = ${id}`;
		// The documents of the car are not for the viewers
		const { plate: _plate, vin: _vin, ...shown } = body;
		ctx.hub.toDevice(id, { type: "device", deviceId: id, ...body }, { type: "device", deviceId: id, ...shown });
		return { ok: true };
	});

	/**
	 * Releases the tracker (car sold, tracker moved): shares, areas and history deleted, the
	 * tracker can be added again with its pairing code. A phone is deleted.
	 */
	app.delete("/api/devices/:id", async (request) => {
		const { id } = parse(idParams, request.params);
		const access = await requireDevice(sql, request.auth!.user, id, "owner");
		requireRecentLogin(request);
		await notStolen(id);
		const users = await releaseDevice(sql, id, access.kind);
		for (const userId of users) await ctx.hub.refreshUser(userId);
		return { ok: true };
	});

	// --- Tracker of a vehicle: moved to another vehicle, or removed
	app.post("/api/devices/:id/tracker/move", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({ vehicleId: vehicleId.optional(), vehicle: vehicleBody.optional(), archive: z.boolean().default(false) })
			.refine(value => (value.vehicleId === undefined) !== (value.vehicle === undefined), "vehicleId or a new vehicle"), request.body);
		const userId = request.auth!.user.id;
		await requireTracker(sql, request.auth!.user, id);
		// The people the car is shared with no longer get its alarms
		requireRecentLogin(request);
		await notStolen(id);
		const { target, imei } = await sql.begin(async tx => {
			const target = body.vehicleId ?? await createVehicle(tx, userId, body.vehicle!);
			await ownVehicle(tx, userId, target);
			const imei = await moveTracker(tx, id, target);
			if (body.archive) await tx`UPDATE devices SET archived_at = now() WHERE id = ${id}`;
			return { target, imei };
		});
		trackers.disconnect(imei);
		// A pause was for the car left: the antitheft starts again in the new one
		await ctx.commands.create(target, "antitheft", 0, userId);
		await ctx.hub.devicesChanged([id, target]);
		request.log.info({ from: id, to: target }, "Tracker moved");
		return { id: target };
	});

	/** The vehicle stays with its history, the tracker can be paired again with its code */
	app.delete("/api/devices/:id/tracker", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		requireRecentLogin(request);
		await notStolen(id);
		const imei = await sql.begin(tx => detachTracker(tx, id));
		trackers.disconnect(imei);
		await ctx.hub.devicesChanged([id]);
		return { ok: true };
	});

	// --- Sharing (view only)
	app.get("/api/devices/:id/shares", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireDevice(sql, request.auth!.user, id, "owner");
		return sql`
			SELECT u.id AS "userId", u.name, du.expires_at AS "expiresAt", du.created_at AS "createdAt"
			FROM device_users du JOIN users u ON u.id = du.user_id
			WHERE du.device_id = ${id} AND du.role = 'viewer' AND (du.expires_at IS NULL OR du.expires_at > now())
			ORDER BY u.name`;
	});

	/** Only with friends: the users of the platform don't see each other */
	app.post("/api/devices/:id/shares", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({ userId, expiresAt: shareEnd }), request.body);
		await requireDevice(sql, request.auth!.user, id, "owner");
		requireRecentLogin(request);
		if (body.userId === request.auth!.user.id) throw badRequest("You already own this device", "share_self");
		const [user] = await sql<{ id: number }[]>`
			SELECT u.id FROM users u JOIN friendships f ON f.friend_id = u.id
			WHERE f.user_id = ${request.auth!.user.id} AND u.id = ${body.userId} AND NOT u.disabled`;
		if (!user) throw notFound("No friend with this id");
		await sql.begin(async tx => {
			await lockCount(tx, id);
			const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM device_users WHERE device_id = ${id} AND role = 'viewer'`;
			if (count!.count >= MAX_SHARES) throw badRequest(`At most ${MAX_SHARES} shares`, "too_many_shares");
			await tx`
				INSERT INTO device_users (device_id, user_id, role, expires_at, created_by)
				VALUES (${id}, ${user.id}, 'viewer', ${body.expiresAt}, ${request.auth!.user.id})
				ON CONFLICT (device_id, user_id) DO UPDATE SET expires_at = excluded.expires_at`;
		});
		await ctx.hub.refreshUser(user.id);
		return { ok: true, userId: user.id };
	});

	app.patch("/api/devices/:id/shares/:userId", async (request) => {
		const { id, userId } = parse(shareParams, request.params);
		const body = parse(z.strictObject({ expiresAt: shareEnd }), request.body);
		await requireDevice(sql, request.auth!.user, id, "owner");
		// Like a new share: a temporary one could become permanent
		requireRecentLogin(request);
		const updated = await sql`
			UPDATE device_users SET expires_at = ${body.expiresAt}
			WHERE device_id = ${id} AND user_id = ${userId} AND role = 'viewer'`;
		if (updated.count !== 1) throw notFound("Share not found");
		await ctx.hub.refreshUser(userId);
		return { ok: true };
	});

	/** The owner revokes a share */
	app.delete("/api/devices/:id/shares/:userId", async (request) => {
		const { id, userId } = parse(shareParams, request.params);
		await requireDevice(sql, request.auth!.user, id, "owner");
		// Family who would get the alarms of the car
		requireRecentLogin(request);
		await removeViewer(id, userId);
		return { ok: true };
	});

	/** A viewer stops receiving a shared device */
	app.delete("/api/devices/:id/access", async (request) => {
		const { id } = parse(idParams, request.params);
		const access: Access = await requireDevice(sql, request.auth!.user, id);
		if (access.role === "owner") throw badRequest("The owner removes the tracker instead", "owner_cannot_leave");
		// Its alarms and areas end too
		requireRecentLogin(request);
		await removeViewer(id, request.auth!.user.id);
		return { ok: true };
	});

	async function removeViewer (deviceId: number, userId: number): Promise<void> {
		const deleted = await sql`DELETE FROM device_users WHERE device_id = ${deviceId} AND user_id = ${userId} AND role = 'viewer'`;
		if (deleted.count !== 1) throw notFound("Share not found");
		await sql`DELETE FROM geofences WHERE device_id = ${deviceId} AND user_id = ${userId}`;
		await sql`DELETE FROM notification_settings WHERE device_id = ${deviceId} AND user_id = ${userId}`;
		await ctx.hub.refreshUser(userId);
	}

	// --- Commands of the owner
	app.get("/api/devices/:id/commands", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		return { commands: await ctx.commands.recent(id), state: await ctx.commands.state(id) };
	});

	app.post("/api/devices/:id/commands", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({
			type: z.enum(["live", "antitheft", "locate"]),
			// LIVE up to 2 hours, ANTITHEFT pause up to 30 days; 0 = stop / resume
			seconds: z.number().int().min(0).max(30 * 86400).default(0)
		}), request.body);
		await requireTracker(sql, request.auth!.user, id);
		if (body.type === "live" && body.seconds > 7200) throw badRequest("Live tracking for 2 hours at most", "live_too_long");
		// Pausing the antitheft: what a thief with the phone would do first
		if (body.type === "antitheft" && body.seconds > 0) {
			requireRecentLogin(request);
			// The tracker of a stolen car ignores it
			await notStolen(id);
		}
		const command = await ctx.commands.create(id, body.type as CommandType, body.seconds, request.auth!.user.id);
		// Who pauses the antitheft knows about the alarm
		if (body.type === "antitheft" && body.seconds > 0) await seeDevice(ctx, id, request.auth!.user.id);
		return { command };
	});

	// --- Alerts of the logged user on a device they see (owner or viewer)
	app.patch("/api/devices/:id/alerts", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({
			// Hours standing still outside the areas of the user, null = off
			stopAlertHours: z.number().int().min(1).max(72).nullable().optional(),
			// Speed of a trip (km/h) and hours of the week in which a trip is notified, null = off
			speedAlert: z.number().int().min(30).max(250).nullable().optional(),
			usageSchedule: scheduleSchema.nullable().optional(),
			// Battery (%) of a phone shared with the user, null = off
			batteryAlert: z.number().int().min(5).max(50).nullable().optional(),
			// Alarm of the car of a tracker shared with the user (the owner can't turn it off)
			carAlarm: z.boolean().optional()
		}), request.body);
		const userId = request.auth!.user.id;
		const access = await requireDevice(sql, request.auth!.user, id);
		if (body.batteryAlert !== undefined && (access.kind !== "phone" || access.role !== "viewer")) {
			throw badRequest("Only for phones shared with you", "not_a_shared_phone");
		}
		const sharedTracker = access.kind === "tracker" && access.role === "viewer";
		if (body.carAlarm !== undefined && !sharedTracker) throw badRequest("Only for trackers shared with you", "not_a_shared_tracker");
		// Turning an alarm off: a recent login, as for the alarms of the owner
		const [current] = await sql<{ stop: number | null; speed: number | null; schedule: Schedule | null; battery: number | null }[]>`
			SELECT stop_alert_hours AS stop, speed_alert AS speed, usage_schedule AS schedule, battery_alert AS battery
			FROM device_users WHERE device_id = ${id} AND user_id = ${userId}`;
		if (body.carAlarm === false || quieterAlerts(current!, body)) requireRecentLogin(request);
		const [row] = await sql<{ stopAlertHours: number | null; speedAlert: number | null; usageSchedule: Schedule | null; batteryAlert: number | null; carAlarmNotify: boolean }[]>`
			UPDATE device_users SET
				stop_alert_hours = ${body.stopAlertHours === undefined ? sql`stop_alert_hours` : body.stopAlertHours},
				speed_alert = ${body.speedAlert === undefined ? sql`speed_alert` : body.speedAlert},
				usage_schedule = ${body.usageSchedule === undefined ? sql`usage_schedule` : body.usageSchedule === null ? null : sql.json(body.usageSchedule)},
				battery_alert = ${body.batteryAlert === undefined ? sql`battery_alert` : body.batteryAlert},
				battery_alerted = ${body.batteryAlert === undefined ? sql`battery_alerted` : false},
				car_alarm_notify = ${body.carAlarm ?? sql`car_alarm_notify`}
			WHERE device_id = ${id} AND user_id = ${userId}
			RETURNING stop_alert_hours AS "stopAlertHours", speed_alert AS "speedAlert", usage_schedule AS "usageSchedule",
				battery_alert AS "batteryAlert", car_alarm_notify AS "carAlarmNotify"`;
		const trips = { stopAlertHours: row!.stopAlertHours, speedAlert: row!.speedAlert, usageSchedule: row!.usageSchedule };
		if (access.kind === "phone" && access.role === "viewer") return { ...trips, batteryAlert: row!.batteryAlert };
		return sharedTracker ? { ...trips, carAlarmNotify: row!.carAlarmNotify } : trips;
	});

	// --- Alarm notifications of the owner
	app.get("/api/devices/:id/notification-settings", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		const [row] = await sql<{ kinds: string[] }[]>`
			SELECT kinds FROM notification_settings WHERE user_id = ${request.auth!.user.id} AND device_id = ${id}`;
		return { kinds: row?.kinds ?? [...KINDS], available: KINDS };
	});

	app.put("/api/devices/:id/notification-settings", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({ kinds: z.array(z.enum(KINDS)).max(KINDS.length) }), request.body);
		await requireTracker(sql, request.auth!.user, id);
		// Turning an alarm off silences the antitheft: a recent login, as for a pause
		const [current] = await sql<{ kinds: string[] }[]>`
			SELECT kinds FROM notification_settings WHERE user_id = ${request.auth!.user.id} AND device_id = ${id}`;
		const kept = new Set<string>(body.kinds);
		if ((current?.kinds ?? KINDS).some(kind => !kept.has(kind))) requireRecentLogin(request);
		await sql`
			INSERT INTO notification_settings (user_id, device_id, kinds) VALUES (${request.auth!.user.id}, ${id}, ${[...new Set(body.kinds)]})
			ON CONFLICT (user_id, device_id) DO UPDATE SET kinds = excluded.kinds`;
		return { ok: true };
	});
}
