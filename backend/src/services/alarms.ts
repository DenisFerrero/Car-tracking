import type { FastifyBaseLogger } from "fastify";
import type { Sql, Tx } from "../db.ts";
import { ALARM_EVENTS, EVENT } from "../protocol/protocol.ts";
import type { Hub } from "./hub.ts";
import { carAlarmKinds } from "./notifier.ts";
import type { CarAlarmKind, Notifier } from "./notifier.ts";

// Alarms of the trackers, from the events of their points to the notifications. The events are
// saved with their point, in one transaction (table pending_events): a server stopped, or a
// database that fails, between the point and its notification loses nothing. They are told at
// once, tried again after a failure, and found again at the start of the server.

const RETRY_MS = [2e3, 10e3, 30e3, 60e3, 5 * 60e3, 15 * 60e3];
const KEEP_MS = 86400e3;

interface Pending {
	time: Date;
	events: number;
	lat: number | null;
	lon: number | null;
	attempts: number;
	created_at: Date;
}

export class Alarms {
	readonly #sql: Sql;
	readonly #log: FastifyBaseLogger;
	readonly #hub: Hub;
	readonly #notifier: Notifier;
	/** Work in progress per device: its events in their order, one run at a time */
	readonly #running = new Map<number, Promise<void>>();
	readonly #timers = new Set<NodeJS.Timeout>();
	#closed = false;

	constructor (sql: Sql, log: FastifyBaseLogger, hub: Hub, notifier: Notifier) {
		this.#sql = sql;
		this.#log = log;
		this.#hub = hub;
		this.#notifier = notifier;
	}

	/** With the transaction that saves the points: the events to tell */
	static async queue (tx: Tx, deviceId: number, points: { time: Date; events: number; lat: number | null; lon: number | null }[]): Promise<void> {
		const rows = points.filter(point => point.events & ALARM_EVENTS)
			.map(({ time, events, lat, lon }) => ({ device_id: deviceId, time, events: events & ALARM_EVENTS, lat, lon }));
		if (rows.length === 0) return;
		await tx`
			INSERT INTO pending_events ${tx(rows)}
			ON CONFLICT (device_id, time) DO UPDATE SET events = pending_events.events | excluded.events, next_attempt_at = now()`;
	}

	/** Tells the events waiting of a device. Never throws */
	run (deviceId: number): Promise<void> {
		const next = (this.#running.get(deviceId) ?? Promise.resolve()).then(async () => {
			try {
				await this.#work(deviceId);
			} catch (error) {
				if (this.#closed) return;
				this.#log.error({ err: error, deviceId }, "Alarms waiting not read");
				this.#later(deviceId, RETRY_MS[2]!);
			}
		}).finally(() => {
			if (this.#running.get(deviceId) === next) this.#running.delete(deviceId);
		});
		this.#running.set(deviceId, next);
		return next;
	}

	/** What a stop of the server or a failure left behind: at the start, then every minute */
	async resume (): Promise<void> {
		const devices = await this.#sql<{ device_id: number }[]>`SELECT DISTINCT device_id FROM pending_events WHERE next_attempt_at <= now()`;
		await Promise.all(devices.map(({ device_id: id }) => this.run(id)));
	}

	/** Shutdown: the work in progress ends, the rest waits for the next start */
	async close (): Promise<void> {
		this.#closed = true;
		for (const timer of this.#timers) clearTimeout(timer);
		await Promise.all(this.#running.values());
	}

	#later (deviceId: number, ms: number): void {
		if (this.#closed) return;
		const timer = setTimeout(() => {
			this.#timers.delete(timer);
			void this.run(deviceId);
		}, ms).unref();
		this.#timers.add(timer);
	}

	async #work (deviceId: number): Promise<void> {
		if (this.#closed) return;
		const rows = await this.#sql<Pending[]>`
			SELECT time, events, lat, lon, attempts, created_at FROM pending_events
			WHERE device_id = ${deviceId} AND next_attempt_at <= now() ORDER BY time LIMIT 500`;
		for (const row of rows) {
			if (this.#closed) return;
			try {
				await this.#tell(deviceId, row);
				// Another event of the same second, arrived meanwhile, stays
				await this.#sql`UPDATE pending_events SET events = events & ~${row.events}::int WHERE device_id = ${deviceId} AND time = ${row.time}`;
				await this.#sql`DELETE FROM pending_events WHERE device_id = ${deviceId} AND time = ${row.time} AND events = 0`;
			} catch (error) {
				// The next alarms go on; this one again later
				const delay = RETRY_MS[Math.min(row.attempts, RETRY_MS.length - 1)]!;
				const over = Date.now() - row.created_at.getTime() > KEEP_MS;
				this.#log.error({ err: error, deviceId, attempts: row.attempts + 1 }, over ? "Alarm not told, given up" : "Alarm not told, tried again later");
				if (over) {
					await this.#sql`DELETE FROM pending_events WHERE device_id = ${deviceId} AND time = ${row.time}`;
					continue;
				}
				await this.#sql`
					UPDATE pending_events SET attempts = attempts + 1, next_attempt_at = now() + ${`${delay} milliseconds`}::interval
					WHERE device_id = ${deviceId} AND time = ${row.time}`;
				this.#later(deviceId, delay + 50);
			}
		}
	}

	/** The notifications of a point; told twice after a failure halfway, each arrives once */
	async #tell (deviceId: number, { time, events, lat, lon }: Pending): Promise<void> {
		const position = { lat, lon };
		await this.#notifier.notifyEvents(deviceId, events, time, position);
		for (const kind of carAlarmKinds(events)) await this.#carAlarm(deviceId, kind, time, position);
		if (events & EVENT.CRASH) await this.#notifier.notifyCrash(deviceId, time, position);
	}

	/** Start or end of an alarm of the car: state of the device for the apps, then the notifications */
	async #carAlarm (deviceId: number, kind: CarAlarmKind, time: Date, position: { lat: number | null; lon: number | null }): Promise<void> {
		// A late point (offline spool) doesn't move the state back, nor start an alarm already over. A
		// vehicle that had another tracker, or none, has no state: the end would never come
		const [state] = kind === "car_alarm"
			? await this.#sql<{ since: Date | null }[]>`
				UPDATE devices d SET car_alarm_since = ${time} WHERE id = ${deviceId} AND kind = 'tracker'
					AND (car_alarm_since IS NULL OR car_alarm_since < ${time})
					AND NOT EXISTS (SELECT 1 FROM tracker_installations i WHERE i.vehicle_id = d.id AND i.removed_at IS NULL
						AND date_trunc('second', i.installed_at) > ${time})
					AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.device_id = ${deviceId} AND p.time > ${time}
						AND p.events & ${EVENT.CAR_ALARM_END}::int <> 0)
				RETURNING car_alarm_since AS since`
			: await this.#sql<{ since: Date | null }[]>`
				UPDATE devices SET car_alarm_since = NULL WHERE id = ${deviceId} AND car_alarm_since <= ${time}
				RETURNING car_alarm_since AS since`;
		if (state) {
			const event = { type: "car_alarm", deviceId, since: state.since };
			this.#hub.toDevice(deviceId, event, event);
		}
		await this.#notifier.notifyCarAlarm(deviceId, kind, time, position);
	}
}
