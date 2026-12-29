import type { Sql, Tx } from "../db.ts";
import { DEFAULT_LOCALE } from "../i18n.ts";
import type { Locale, NotificationData, NotificationKind } from "../i18n.ts";
import { EVENT } from "../protocol/protocol.ts";
import { canSee } from "./access.ts";
import type { Role } from "./access.ts";
import type { Hub } from "./hub.ts";
import { announceIncident, openIncident } from "./incidents.ts";
import type { Places } from "./places.ts";
import type { NewError } from "./platform-log.ts";
import type { Push } from "./push.ts";
import type { MonthTotals } from "./summary.ts";

// Notifications: stored for the inbox of the app (kind + values, the app writes the text
// in its language), sent on the realtime channel and as push notifications to the phones and
// browsers that asked for them (src/services/push.ts).
//
// - alarms and state of the tracker (KINDS): only the owner, per kind settings
// - alarm of the car's own anti-theft (CAR_ALARM_KINDS): always the owner, the viewers unless
//   they turned it off
// - crash (an impact): the owner and the viewers, always
// - arrival areas: the user who created the area (owner or viewer)
// - long stop, low battery of a phone, speed and hours of the trips: each user, by their own
//   settings on the device
// - summary of the month: each user who wants it, no device
// - errors never seen before in the platform log: the administrators who want them
// - parking: proposal at the ignition off (owners who want it), reminder and end (who set it)
// - alarms that wait for an answer (src/services/incidents.ts): the person chosen by the owner when
//   nobody answers, then who saw it
// - new login of the user while other sessions of theirs are open: a login that wasn't them
//   shows up on the phone they use, which can end that session (Account > Sessions)

// Notifications told with the address of the position (when known within ADDRESS_BUDGET_MS)
const ADDRESS_KINDS = new Set<NotificationKind>(["motion", "tilt", "power_lost", "silence", "towed", "car_alarm", "crash", "long_stop", "speeding", "usage_hours", "parking_prompt"]);
const ADDRESS_BUDGET_MS = 1500;

export const KINDS = ["motion", "tilt", "towed", "power_lost", "low_battery", "silence", "offline", "online", "battery_health", "maintenance", "firmware"] as const;
export type Kind = typeof KINDS[number];

export const CAR_ALARM_KINDS = ["car_alarm", "car_alarm_end"] as const;
export type CarAlarmKind = typeof CAR_ALARM_KINDS[number];

/** Notifications of the events of a point, among the kinds a user keeps on (null: all of them) */
export function kindsOfEvents (events: number, enabled: readonly string[] | null = null): Kind[] {
	const kinds: Kind[] = [];
	const on = (kind: Kind) => enabled === null || enabled.includes(kind);
	// The car alarm says more than the motion and the tilt that come with it, a crash (its own
	// notification) more than the motion; tilt and power loss are more specific than the motion,
	// but only when the user receives them: a kind turned off never hides another one
	const carAlarm = (events & EVENT.CAR_ALARM) !== 0;
	if ((events & EVENT.TILT) && !carAlarm && on("tilt")) kinds.push("tilt");
	if ((events & EVENT.POWER_LOST) && on("power_lost")) kinds.push("power_lost");
	if ((events & EVENT.MOTION) && kinds.length === 0 && !carAlarm && !(events & EVENT.CRASH) && on("motion")) kinds.push("motion");
	if ((events & EVENT.LOW_BATTERY) && on("low_battery")) kinds.push("low_battery");
	return kinds;
}

/** Start and end of an alarm of the car (both when they travel on the same point) */
export function carAlarmKinds (events: number): CarAlarmKind[] {
	const kinds: CarAlarmKind[] = [];
	if (events & EVENT.CAR_ALARM) kinds.push("car_alarm");
	if (events & EVENT.CAR_ALARM_END) kinds.push("car_alarm_end");
	return kinds;
}

/** Browser and system of a user agent, short ("Firefox, Windows"); empty for the app and the unknown ones */
export function shortAgent (userAgent: string | undefined): string {
	const ua = userAgent ?? "";
	const browser = ua.includes("Firefox/") ? "Firefox" : ua.includes("Edg/") ? "Edge" : ua.includes("Chrome/") ? "Chrome"
		: ua.includes("Safari/") ? "Safari" : "";
	const system = ua.includes("Android") ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : ua.includes("Windows") ? "Windows"
		: ua.includes("Mac OS") ? "macOS" : ua.includes("Linux") ? "Linux" : "";
	return [browser, system].filter(Boolean).join(", ");
}

export function deviceName (device: { name: string; imei: string | null }): string {
	return device.name || (device.imei ? `Tracker ${device.imei.slice(-4)}` : "Phone");
}

interface Recipient {
	user_id: number;
	name: string;
	imei: string | null;
}

interface Position {
	lat: number | null;
	lon: number | null;
}

export class Notifier {
	readonly #sql: Sql;
	readonly #hub: Hub;
	readonly #push: Push | null;
	readonly #places: Places | null;
	/** Inside together(): its transaction, and what to tell once it's saved */
	#open: { tx: Tx; tell: (() => void)[] } | null = null;

	constructor (sql: Sql, hub: Hub, push: Push | null = null, places: Places | null = null) {
		this.#sql = sql;
		this.#hub = hub;
		this.#push = push;
		this.#places = places;
	}

	/**
	 * A mark "already told" and its notifications in one transaction: a failure or a stop of the
	 * server halfway saves neither, and the next run tells it. The apps are told once it's saved
	 */
	async together<T> (work: (tx: Tx, notifier: Notifier) => Promise<T>): Promise<T> {
		const inside = new Notifier(this.#sql, this.#hub, this.#push, this.#places);
		const tell: (() => void)[] = [];
		const result = await this.#sql.begin(async tx => {
			inside.#open = { tx, tell };
			return work(tx, inside);
		}) as T;
		for (const item of tell) item();
		return result;
	}

	/** The transaction of together(), or the pool */
	get #db (): Sql | Tx {
		return this.#open?.tx ?? this.#sql;
	}

	/** Alarm or state change of a tracker, health of the car and deadlines, for its owner */
	async notifyDevice (deviceId: number, kind: Kind, at: Date, position: Position = { lat: null, lon: null },
		extra: Omit<NotificationData, "device" | "time"> = {}): Promise<void> {
		const recipients = await this.#db<{ user_id: number; name: string; imei: string | null }[]>`
			SELECT du.user_id, d.name, d.imei FROM device_users du
			JOIN users u ON u.id = du.user_id AND NOT u.disabled
			JOIN devices d ON d.id = du.device_id
			LEFT JOIN notification_settings ns ON ns.user_id = du.user_id AND ns.device_id = du.device_id
			WHERE du.device_id = ${deviceId} AND du.role = 'owner' AND (ns.kinds IS NULL OR ${kind} = ANY (ns.kinds))`;
		const address = await this.#addresses(kind, position, recipients);
		for (const recipient of recipients) await this.#deliver(recipient.user_id, deviceId, kind, { ...told(recipient, at), ...extra }, position, { address, owner: true });
	}

	/** Events of a point of a tracker (not the car alarm nor the crash), for its owner */
	async notifyEvents (deviceId: number, events: number, at: Date, position: Position): Promise<void> {
		if (kindsOfEvents(events).length === 0) return;
		const recipients = await this.#db<{ user_id: number; name: string; imei: string | null; kinds: string[] | null }[]>`
			SELECT du.user_id, d.name, d.imei, ns.kinds FROM device_users du
			JOIN users u ON u.id = du.user_id AND NOT u.disabled
			JOIN devices d ON d.id = du.device_id
			LEFT JOIN notification_settings ns ON ns.user_id = du.user_id AND ns.device_id = du.device_id
			WHERE du.device_id = ${deviceId} AND du.role = 'owner'`;
		const address = await this.#addresses("motion", position, recipients);
		for (const recipient of recipients) {
			for (const kind of kindsOfEvents(events, recipient.kinds)) {
				await this.#deliver(recipient.user_id, deviceId, kind, told(recipient, at), position, { address, once: true, owner: true });
			}
		}
	}

	/** Alarm of the car: the owner always (no settings can silence it), the viewers who keep it on */
	async notifyCarAlarm (deviceId: number, kind: CarAlarmKind, at: Date, position: Position): Promise<void> {
		const recipients = await this.#db<{ user_id: number; name: string; imei: string | null; role: Role; since: Date }[]>`
			SELECT du.user_id, d.name, d.imei, du.role, du.created_at AS since FROM device_users du
			JOIN users u ON u.id = du.user_id AND NOT u.disabled
			JOIN devices d ON d.id = du.device_id
			WHERE du.device_id = ${deviceId} AND (du.expires_at IS NULL OR du.expires_at > now())
				AND (du.role = 'owner' OR du.car_alarm_notify)
			ORDER BY du.role = 'owner' DESC, du.user_id`;
		// Kept by a tracker without a network: the viewers don't see what is from before their share
		const seeing = recipients.filter(recipient => canSee(recipient, at));
		const address = await this.#addresses(kind, position, seeing);
		for (const recipient of seeing) {
			await this.#deliver(recipient.user_id, deviceId, kind, told(recipient, at), position, { address, once: true, owner: recipient.role === "owner" });
		}
	}

	/**
	 * Crash (an impact above the threshold of the accelerometer): the owner and every viewer of
	 * an active share, with no settings to silence it, the people who could help
	 */
	async notifyCrash (deviceId: number, at: Date, position: Position): Promise<void> {
		const recipients = await this.#db<{ user_id: number; name: string; imei: string | null; role: Role; since: Date }[]>`
			SELECT du.user_id, d.name, d.imei, du.role, du.created_at AS since FROM device_users du
			JOIN users u ON u.id = du.user_id AND NOT u.disabled
			JOIN devices d ON d.id = du.device_id
			WHERE du.device_id = ${deviceId} AND (du.expires_at IS NULL OR du.expires_at > now())
			ORDER BY du.role = 'owner' DESC, du.user_id`;
		// Kept by a tracker without a network: the viewers don't see what is from before their share
		const seeing = recipients.filter(recipient => canSee(recipient, at));
		const address = await this.#addresses("crash", position, seeing);
		for (const recipient of seeing) {
			await this.#deliver(recipient.user_id, deviceId, "crash", told(recipient, at), position, { address, once: true, owner: recipient.role === "owner" });
		}
	}

	/** Alert chosen by a user on a device they see: long stop, low battery of a phone, speed and hours of the trips */
	async notifyUser (userId: number, deviceId: number, kind: "long_stop" | "phone_battery" | "speeding" | "usage_hours", at: Date,
		extra: Pick<NotificationData, "battery" | "hours" | "speed" | "limit">, position: Position = { lat: null, lon: null }): Promise<void> {
		const [recipient] = await this.#db<{ name: string; imei: string | null }[]>`
			SELECT d.name, d.imei FROM users u, devices d WHERE u.id = ${userId} AND NOT u.disabled AND d.id = ${deviceId}`;
		if (!recipient) return;
		await this.#deliver(userId, deviceId, kind, { device: deviceName(recipient), time: at.toISOString(), ...extra }, position);
	}

	/** A device entered or left an arrival area of a user */
	async notifyArea (userId: number, deviceId: number, kind: "geofence_enter" | "geofence_exit", area: string, at: Date, position: Position): Promise<void> {
		const [recipient] = await this.#db<{ name: string; imei: string | null }[]>`
			SELECT d.name, d.imei FROM users u, devices d WHERE u.id = ${userId} AND NOT u.disabled AND d.id = ${deviceId}`;
		if (!recipient) return;
		await this.#deliver(userId, deviceId, kind, { device: deviceName(recipient), area, time: at.toISOString() }, position);
	}

	/** Totals of the month just ended (src/services/summary.ts) */
	async notifySummary (userId: number, month: string, totals: MonthTotals): Promise<void> {
		const [recipient] = await this.#db`SELECT 1 FROM users WHERE id = ${userId} AND NOT disabled`;
		if (!recipient) return;
		await this.#deliver(userId, null, "monthly_summary", {
			device: "", month, distanceKm: totals.distanceKm, trips: totals.trips, cost: totals.cost, time: new Date().toISOString()
		}, { lat: null, lon: null });
	}

	/** Parking of a vehicle: proposal, reminder before the end, end (time: the ignition off or the end) */
	async notifyParking (userId: number, deviceId: number, kind: "parking_prompt" | "parking_reminder" | "parking_expired", at: Date,
		extra: Pick<NotificationData, "minutes">, position: Position): Promise<void> {
		const [recipient] = await this.#db<{ name: string; imei: string | null }[]>`
			SELECT d.name, d.imei FROM users u, devices d WHERE u.id = ${userId} AND NOT u.disabled AND d.id = ${deviceId}`;
		if (!recipient) return;
		await this.#deliver(userId, deviceId, kind, { device: deviceName(recipient), time: at.toISOString(), ...extra },
			{ lat: position.lat, lon: position.lon });
	}

	/** Alarm the owner didn't answer, for the person they chose (by: the owner) */
	async notifyContact (userId: number, deviceId: number, incident: number, data: Pick<NotificationData, "device" | "by" | "alarm">, at: Date): Promise<void> {
		await this.#deliver(userId, deviceId, "alarm_contact", { ...data, time: at.toISOString() }, { lat: null, lon: null }, { incident });
	}

	/** Alarm answered by somebody else (by) */
	async notifySeen (userId: number, deviceId: number, data: Pick<NotificationData, "device" | "by" | "alarm">): Promise<void> {
		await this.#deliver(userId, deviceId, "alarm_seen", { ...data, time: new Date().toISOString() }, { lat: null, lon: null });
	}

	/** Tracker there again, for the contact told of its silence */
	async notifyBack (userId: number, deviceId: number, device: string): Promise<void> {
		await this.#deliver(userId, deviceId, "online", { device, time: new Date().toISOString() }, { lat: null, lon: null });
	}

	/** New login of the user (the session just opened sees it too) */
	async notifyLogin (userId: number, client: "web" | "app", agent: string): Promise<void> {
		await this.#deliver(userId, null, "new_login", { device: "", client, agent, time: new Date().toISOString() }, { lat: null, lon: null });
	}

	/** New errors of the platform log: the first one in the text, the count of the others */
	async notifyAdmins (errors: NewError[]): Promise<void> {
		const admins = await this.#db<{ id: number }[]>`
			SELECT id FROM users WHERE is_admin AND admin_alerts AND NOT disabled`;
		const [first] = errors;
		for (const admin of admins) {
			await this.#deliver(admin.id, null, "platform_error", {
				device: "", source: first!.source, message: first!.message.slice(0, 200), others: errors.length - 1, time: new Date().toISOString()
			}, { lat: null, lon: null });
		}
	}

	/** Address of the position in the languages of the recipients: asked once per event, a moment at most */
	async #addresses (kind: NotificationKind, position: Position, recipients: Pick<Recipient, "user_id">[]): Promise<Map<number, string>> {
		const { lat, lon } = position;
		const places = this.#places;
		if (!places?.enabled || !ADDRESS_KINDS.has(kind) || lat === null || lon === null || recipients.length === 0) return new Map();
		const users = await this.#db<{ id: number; locale: Locale | null }[]>`
			SELECT id, locale FROM users WHERE id = ANY (${recipients.map(recipient => recipient.user_id)}::int[])`;
		const locales = [...new Set(users.map(user => user.locale ?? DEFAULT_LOCALE))];
		const known = new Map(await Promise.all(locales.map(async locale => [locale, await places.quickAddress(lat, lon, locale, ADDRESS_BUDGET_MS)] as const)));
		const addresses = new Map<number, string>();
		for (const user of users) {
			const address = known.get(user.locale ?? DEFAULT_LOCALE);
			if (address) addresses.set(user.id, address);
		}
		return addresses;
	}

	/**
	 * Stores a notification with the push messages it needs, then tells the open apps.
	 * once: an event of a tracker, told again after a failure, arrives once. owner: of the vehicle,
	 * an alarm waits for their answer; incident: the one a notification for somebody else is about
	 */
	async #deliver (userId: number, deviceId: number | null, kind: NotificationKind, values: NotificationData, position: Position,
		{ address, once = false, owner = false, incident = null }: { address?: Map<number, string>; once?: boolean; owner?: boolean; incident?: number | null } = {}): Promise<void> {
		const where = (address ?? await this.#addresses(kind, position, [{ user_id: userId }])).get(userId);
		const data = where ? { ...values, address: where } : values;
		const dedupe = once ? `${deviceId}/${kind}/${data.time}` : null;
		let waiting: number | null = null;
		const store = async (tx: Tx) => {
			const [row] = await tx<{ id: number; created_at: Date }[]>`
				INSERT INTO notifications (user_id, device_id, kind, data, lat, lon, dedupe, incident_id)
				VALUES (${userId}, ${deviceId}, ${kind}, ${this.#sql.json(data as never)}, ${position.lat}, ${position.lon}, ${dedupe}, ${incident})
				ON CONFLICT (user_id, dedupe) WHERE dedupe IS NOT NULL DO NOTHING
				RETURNING id, created_at`;
			if (!row) return null;
			if (owner && deviceId !== null) {
				waiting = await openIncident(tx, deviceId, userId, kind, new Date(data.time));
				if (waiting !== null) await tx`UPDATE notifications SET incident_id = ${waiting} WHERE id = ${row.id}`;
			}
			await this.#push?.enqueue(tx, userId, { id: row.id, deviceId, kind, data });
			return row;
		};
		const open = this.#open;
		const notification = open ? await store(open.tx) : await this.#sql.begin(store);
		if (!notification) return;
		const tell = () => {
			this.#hub.toUser(userId, {
				type: "notification",
				notification: { id: notification.id, deviceId, kind, data, lat: position.lat, lon: position.lon, createdAt: notification.created_at, readAt: null }
			});
			this.#push?.flush(userId);
			// The notification is there anyway: the apps read the incident with the device too
			if (waiting !== null) void announceIncident({ sql: this.#sql, hub: this.#hub }, waiting).catch(() => {});
		};
		if (open) open.tell.push(tell);
		else tell();
	}
}

const told = (recipient: Recipient, at: Date) => ({ device: deviceName(recipient), time: at.toISOString() });
