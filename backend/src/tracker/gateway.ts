import type { WebSocket } from "ws";
import type { Context } from "../context.ts";
import type { Tx } from "../db.ts";
import { IMEI_PATTERN } from "../crypto/device.ts";
import { EVENT, FW_CHUNK_SIZE, FW_MAX_WINDOW, MAX_FRAME_SIZE, ProtocolError, STATUS, TYPE, decodeCommandResult, decodeFirmwareRequest,
	decodeFirmwareResult, decodeHello, decodeTelemetry, decryptFrame, encodeFirmwareChunk, parseFrame, plainType } from "../protocol/protocol.ts";
import type { Point } from "../protocol/protocol.ts";
import { viewerPosition } from "../services/access.ts";
import type { Cells } from "../services/cells.ts";
import type { Downlink } from "../services/commands.ts";
import { alertDriving } from "../services/driving.ts";
import { checkTheftMode, detectTowed } from "../services/theft.ts";
import { Alarms } from "../services/alarms.ts";
import { promptParking } from "../services/parking.ts";
import { Throttle, addressKey } from "../services/throttle.ts";
import { vehiclesAt } from "../services/trackers.ts";

// Gateway of the trackers: one WebSocket per tracker on /tracker (TLS terminated by the
// proxy), every binary message is one frame of the protocol. No broker in between: the
// frame type says what a message is and the connection says which tracker sent it.
//
// - the first frame must be a HELLO authenticated with the key of its IMEI, within
//   helloMs: the server answers with the ACK (with the counter of the HELLO), then sends the
//   pending commands
// - then TELEMETRY, COMMAND_RESULT
//   and UPDATE_CHECK (daily, automatic updates) with the device id of the ACK; a frame that fails
//   the authentication is dropped, any other frame type or a text message ends the
//   connection
// - TELEMETRY is confirmed with a TELEMETRY_ACK after the database write: the counter of the
//   last frame handled, one confirmation for several frames (see #acknowledge). A TELEMETRY
//   frame that can't be saved (database error, authentication) stops the confirmations and
//   closes the connection: the tracker keeps the points not confirmed and sends them again on
//   the next one (a point sent twice hits the primary key and is confirmed again). What
//   follows the write (alarms, areas, parking) can't stop the confirmation: its failures are
//   logged one by one
// - firmware updates (src/services/firmware.ts): the offer after the commands, then the
//   plain FW_REQUEST / FW_RESULT of the tracker, answered with FW_CHUNK
// - the tracker keeps the connection alive with WebSocket pings (answered by ws), a
//   connection silent for idleMs is closed
// - per client address (IPv6: per /64): at most 30 connections a minute and 10 failed HELLO
//   in 10 minutes, then a ban (checked before any work, no cost for floods)
// - connections waiting for their HELLO have places of their own, in all and per address:
//   sockets that never authenticate can't take the places of the trackers (maxClients counts
//   only the authenticated ones)
// - every frame received on an authenticated connection is saved, also when the connection
//   ends before its turn (the tracker may close before the confirmation arrives, then it sends
//   the points again). Only what is sent to the tracker needs the connection open.

// Points outside this window are rejected (clock errors, replays of old frames)
const MAX_FUTURE_MS = 10 * 60e3;
// Frames received and not yet processed. Above PAUSE_* the socket is not read any more (TCP
// backpressure: the tracker waits, nothing is lost) until the queue drains; a client that goes
// on anyway (a chunk already read can hold dozens of frames) is closed at maxQueued frames or
// MAX_QUEUED_BYTES, the frames queued until then are still processed.
const PAUSE_FRAMES = 32;
const PAUSE_BYTES = 32 * 1024;
const MAX_QUEUED_BYTES = 256 * 1024;
/** A message above this ends the connection (frames of the firmware: 480 bytes at most) */
const MAX_MESSAGE_BYTES = 2 * MAX_FRAME_SIZE;
// Authenticated frames of the tracker after the ACK
const SEALED_UPLINK = new Set<number>([TYPE.TELEMETRY, TYPE.COMMAND_RESULT, TYPE.UPDATE_CHECK]);
// A TELEMETRY_ACK covers this many frames at most (half of the frames the firmware sends
// without a confirmation, ACK_WINDOW_FRAMES of firmware/ack_window.h)
export const ACK_EVERY_FRAMES = 8;

export interface GatewayOptions {
	/** Time for the first frame (HELLO) after the WebSocket handshake */
	helloMs: number;
	/** Connection closed without frames or pings for this long (> keepalive of the firmware) */
	idleMs: number;
	/** At shutdown, longest wait for the frames already received (then the database closes) */
	drainMs: number;
	/** Frames queued at most (see PAUSE_FRAMES) */
	maxQueued: number;
	/**
	 * While the tracker drives, a TELEMETRY_ACK at most this often (it keeps the points in RAM
	 * meanwhile): less than TELEMETRY_ACK_TIMEOUT_MS of firmware/uplink.cpp, and less than
	 * KEEP_ALIVE_SEC of firmware/configurations.h with a margin for the network delay: the
	 * confirmation keeps the connection alive, the tracker doesn't add a ping every minute
	 */
	ackIntervalMs: number;
	/** Authenticated trackers at most; a new one above it is closed with 1013 (try again later) */
	maxClients: number;
	/** Connections waiting for their HELLO at most, in all and per address (IPv6: per /64) */
	maxPending: number;
	maxPendingPerAddress: number;
}

export const DEFAULT_OPTIONS: GatewayOptions = {
	helloMs: 10e3, idleMs: 3 * 60e3, drainMs: 5e3, maxQueued: 1024, ackIntervalMs: 50e3, maxClients: 1000, maxPending: 200, maxPendingPerAddress: 10
};

interface Session {
	socket: WebSocket;
	ip: string;
	/** Address for the limits (addressKey) */
	key: string;
	/** Waiting for its HELLO: counted in #pending */
	pending: boolean;
	imei: string | null;
	deviceId: number | null;
	/** ACK sent: commands can be delivered */
	ready: boolean;
	queue: Promise<void>;
	queued: number;
	queuedBytes: number;
	/** Closed by the server: no new frames are queued */
	rejected: boolean;
	/** Protocol violation: the frames still queued are dropped too */
	discard: boolean;
	/** Counter of the last TELEMETRY frame handled, and frames handled since the last TELEMETRY_ACK */
	telemetry: number;
	unacked: number;
	/** A point of the frames not confirmed ends a drive, a heartbeat or an alarm: confirmed now */
	urgent: boolean;
	/** Time of the last TELEMETRY_ACK, and the timer of the next one */
	ackedAt: number;
	ackTimer: NodeJS.Timeout | null;
	/** Newest point received: the connection must not fall while it is of an alarm (src/services/silence.ts) */
	last: { time: number; status: number } | null;
	/** A TELEMETRY frame was not saved: no confirmation may cover it */
	acksStopped: boolean;
	timer: NodeJS.Timeout;
}

export function validPoint (point: Point, now: number, retentionDays: number): boolean {
	const time = point.time.getTime();
	if (!Number.isFinite(time) || time < now - retentionDays * 86400e3 || time > now + MAX_FUTURE_MS) return false;
	if (point.lat < -90 || point.lat > 90 || point.lon < -180 || point.lon > 180) return false;
	// 0,0 is "no position": accepted only for the stale points with a cell
	return !(point.lat === 0 && point.lon === 0) || (point.stale && point.cell !== null);
}

/** A cell the columns can hold: a wrong answer of the modem must not cost the position */
export function validCell (cell: Point["cell"]): boolean {
	return cell !== null && cell.mcc <= 999 && cell.mnc <= 999 && cell.area < 2 ** 31 && cell.id <= Number.MAX_SAFE_INTEGER;
}

/** Class 22 of PostgreSQL (data exception): the value is wrong, trying again doesn't help */
function isDataError (error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && /^22...$/.test(code);
}

/** Row of the positions, as saved and as sent to the owner */
function positionRow (deviceId: number, point: Point) {
	const unknown = point.lat === 0 && point.lon === 0;
	const cell = validCell(point.cell) ? point.cell : null;
	return {
		time: point.time,
		device_id: deviceId,
		lat: unknown ? null : point.lat,
		lon: unknown ? null : point.lon,
		altitude: point.altitude,
		speed: point.speed,
		pressure: point.pressure,
		temperature: point.temperature,
		voltage: point.voltage,
		satellites: point.satellites,
		signal: point.signal,
		events: point.events,
		status: point.status,
		stale: point.stale,
		mcc: cell?.mcc ?? null,
		mnc: cell?.mnc ?? null,
		cell_area: cell?.area ?? null,
		cell_id: cell?.id ?? null
	};
}
type PositionRow = ReturnType<typeof positionRow>;

/**
 * One row per second, the resolution of the points: a siren in the same second of another point
 * must not get lost. The events of both, the rest from the last one, its place from the one with a fix
 */
export function mergeSeconds (rows: PositionRow[]): PositionRow[] {
	const merged = new Map<number, PositionRow>();
	for (const row of rows) {
		const before = merged.get(row.time.getTime());
		if (!before) {
			merged.set(row.time.getTime(), row);
			continue;
		}
		const place = (row.lat === null || row.stale) && before.lat !== null && !before.stale
			? { lat: before.lat, lon: before.lon, altitude: before.altitude, stale: false } : {};
		merged.set(row.time.getTime(), { ...row, ...place, events: before.events | row.events });
	}
	return [...merged.values()];
}

/** A timer this late means that the server stood still; the time to read what arrived meanwhile */
const LATE_MS = 500;
const HELLO_GRACE_MS = 2000;

/** Class of the advisory lock of a device while events join its points */
const JOIN_LOCK = 0x6a6f696e;

/** The confirmation of a frame waits this much at most for its alarms: they are saved, and told anyway */
const ALARMS_WAIT_MS = 2000;

export class Gateway implements Downlink {
	readonly #ctx: Context;
	readonly #cells: Cells;
	readonly #options: GatewayOptions;
	readonly #sockets = new Set<Session>();
	readonly #trackers = new Map<string, Session>();
	/** Connections waiting for their HELLO per address, and in all */
	readonly #pending = new Map<string, number>();
	#pendingTotal = 0;
	/** Sessions with frames still to process, also after the end of their connection */
	readonly #busy = new Set<Session>();
	/** Shutting down: new connections refused */
	#closing = false;
	/** Shutdown went past drainMs: the frames left are not processed (the database closes) */
	#stopped = false;
	readonly #connections = new Throttle(30, 60e3, 10 * 60e3);
	readonly #failures = new Throttle(10, 10 * 60e3, 30 * 60e3);
	readonly #sweeper: NodeJS.Timeout;

	constructor (ctx: Context, cells: Cells, options: Partial<GatewayOptions> = {}) {
		this.#ctx = ctx;
		this.#cells = cells;
		this.#options = { ...DEFAULT_OPTIONS, ...options };
		this.#sweeper = setInterval(() => {
			this.#connections.sweep();
			this.#failures.sweep();
		}, 60e3);
	}

	handleWebSocket (socket: WebSocket, ip: string): void {
		if (this.#closing) {
			socket.close(1001, "shutting down");
			return;
		}
		const key = addressKey(ip);
		if (this.#failures.isBanned(key) || !this.#connections.hit(key) || this.#pendingTotal >= this.#options.maxPending
			|| (this.#pending.get(key) ?? 0) >= this.#options.maxPendingPerAddress) {
			socket.close(1008, "rejected");
			return;
		}
		const session: Session = {
			socket, ip, key, pending: true, imei: null, deviceId: null, ready: false, queue: Promise.resolve(), queued: 0, queuedBytes: 0,
			rejected: false, discard: false, telemetry: 0, unacked: 0, urgent: false, ackedAt: 0, ackTimer: null, acksStopped: false, last: null,
			timer: this.#helloTimer(() => session)
		};
		this.#pendingTotal += 1;
		this.#pending.set(key, (this.#pending.get(key) ?? 0) + 1);
		this.#sockets.add(session);

		socket.on("ping", () => this.#alive(session));
		socket.on("message", (data, isBinary) => {
			if (session.rejected) return;
			const payload = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
			if (!isBinary || payload.length > MAX_MESSAGE_BYTES || session.queued >= this.#options.maxQueued
				|| session.queuedBytes + payload.length > MAX_QUEUED_BYTES) {
				// Ends the connection: the frames received so far are still processed
				session.rejected = true;
				socket.close(1003, "unsupported");
				return;
			}
			session.queued += 1;
			session.queuedBytes += payload.length;
			this.#busy.add(session);
			this.#flow(session);
			session.queue = session.queue
				.then(() => this.#handle(session, payload))
				.catch(error => {
					if (error instanceof ProtocolError) this.#ctx.log.info({ err: error, imei: session.imei }, "Frame rejected");
					else this.#ctx.log.error({ err: error, imei: session.imei, component: "tracker" }, "Frame failed");
				})
				.then(() => this.#acknowledge(session, session.queued - 1))
				.finally(() => {
					session.queued -= 1;
					session.queuedBytes -= payload.length;
					if (session.queued === 0) this.#busy.delete(session);
					this.#flow(session);
				});
		});
		socket.on("close", code => {
			clearTimeout(session.timer);
			if (session.ackTimer) clearTimeout(session.ackTimer);
			this.#settle(session);
			this.#sockets.delete(session);
			if (session.imei && this.#trackers.get(session.imei) === session) this.#trackers.delete(session.imei);
			// 1006: no close frame, the firmware sends it before sleeping
			if (code === 1006 && !this.#closing) void session.queue.then(() => this.#lost(session));
		});
	}

	/** Connection fallen in the middle of an alarm: the minutes without the tracker count from here */
	async #lost (session: Session): Promise<void> {
		const { imei, deviceId, last } = session;
		if (!imei || !deviceId || last?.status !== STATUS.ALARM || this.#stopped || this.#trackers.has(imei)) return;
		await this.#afterSave(deviceId, () => this.#ctx.sql`UPDATE devices SET link_lost_at = now() WHERE id = ${deviceId} AND imei = ${imei}`);
	}

	/**
	 * Time for the HELLO. A server that stood still meanwhile (a long computation) fires the timer
	 * before reading what already arrived: a tracker must not pay for it as a wrong key
	 */
	#helloTimer (of: () => Session, wait = this.#options.helloMs): NodeJS.Timeout {
		const due = Date.now() + wait;
		return setTimeout(() => {
			const session = of();
			// Being read: its answer closes or keeps the connection
			if (session.queued > 0) return;
			if (Date.now() - due > LATE_MS) session.timer = this.#helloTimer(of, HELLO_GRACE_MS);
			else this.#fail(session, "No HELLO");
		}, wait);
	}

	/** No longer waiting for its HELLO (authenticated, refused or closed): its place is free */
	#settle (session: Session): void {
		if (!session.pending) return;
		session.pending = false;
		this.#pendingTotal -= 1;
		const left = this.#pending.get(session.key)! - 1;
		if (left > 0) this.#pending.set(session.key, left);
		else this.#pending.delete(session.key);
	}

	/** Bad credentials: counted against the address, the connection is closed */
	#fail (session: Session, reason: string): void {
		this.#settle(session);
		this.#failures.hit(session.key);
		this.#ctx.log.warn({ reason, component: "tracker" }, "Tracker authentication failed");
		session.rejected = true;
		session.socket.close(4001, "unauthorized");
	}

	/** The connection can carry frames to the tracker (it may be closing while its queue drains) */
	#open (session: Session): boolean {
		return session.socket.readyState === session.socket.OPEN;
	}

	/** Backpressure: the socket is read again once the queue drains */
	#flow (session: Session): void {
		const full = session.queued >= PAUSE_FRAMES || session.queuedBytes >= PAUSE_BYTES;
		if (full && !session.socket.isPaused) session.socket.pause();
		else if (!full && session.socket.isPaused) session.socket.resume();
	}

	#alive (session: Session): void {
		// A closed connection needs no timer (frames of its queue are still processed)
		if (!session.imei || !this.#open(session)) return;
		clearTimeout(session.timer);
		session.timer = setTimeout(() => session.socket.terminate(), this.#options.idleMs);
	}

	send (imei: string, payload: Buffer): boolean {
		const session = this.#trackers.get(imei);
		if (!session?.ready || !this.#open(session)) return false;
		session.socket.send(payload, { binary: true });
		return true;
	}

	isReady (imei: string): boolean {
		const session = this.#trackers.get(imei);
		return session !== undefined && session.ready && this.#open(session);
	}

	isConnected (imei: string): boolean {
		return this.#trackers.has(imei);
	}

	/** Tracker moved to another vehicle: it connects again and gets the new id in the ACK */
	disconnect (imei: string): void {
		this.#trackers.get(imei)?.socket.close(4000, "moved");
	}

	get connectedTrackers (): number {
		return this.#trackers.size;
	}

	async #handle (session: Session, payload: Buffer): Promise<void> {
		if (session.discard || this.#stopped) return;
		if (!session.imei) {
			// Never authenticated: after the end of the connection there is nobody to answer,
			// a HELLO is pointless and the other frames can't be trusted
			if (!this.#open(session)) return;
			await this.#authenticate(session, payload);
			return;
		}
		this.#alive(session);
		if (payload.length > MAX_FRAME_SIZE) throw new ProtocolError("Frame too big");
		const plain = plainType(payload);
		if (plain !== null && session.deviceId) {
			// A window of the update is useless once the connection is gone, a result is not
			if (plain === TYPE.FW_REQUEST) {
				if (this.#open(session)) await this.#onFirmwareRequest(session, session.deviceId, payload);
			} else {
				await this.#ctx.firmware.result(session.deviceId, decodeFirmwareResult(payload));
			}
			return;
		}

		const frame = parseFrame(payload);
		if (!SEALED_UPLINK.has(frame.type)) {
			session.rejected = true;
			session.discard = true;
			session.socket.close(1008, "unexpected frame");
			throw new ProtocolError(`Unexpected frame type ${frame.type}`);
		}
		const telemetry = frame.type === TYPE.TELEMETRY;
		try {
			if (!session.deviceId || frame.deviceId !== session.deviceId) throw new ProtocolError(`Unknown device id ${frame.deviceId}`);
			const plaintext = decryptFrame(frame, this.#ctx.secrets.deviceKey(session.imei));
			if (!plaintext) throw new ProtocolError("Authentication failed");
			await this.#traffic(session.deviceId, frame.type, true, payload.length);

			if (telemetry) {
				const points = this.#decodeTelemetry(session.deviceId, plaintext, frame.timestamp);
				await this.#onTelemetry(session.imei, session.deviceId, points);
				for (const { time, status } of points) {
					if (!session.last || time.getTime() >= session.last.time) session.last = { time: time.getTime(), status };
				}
				session.telemetry = frame.counter;
				session.unacked += 1;
				if (points.some(point => point.status !== STATUS.MOVING)) session.urgent = true;
			} else if (frame.type === TYPE.UPDATE_CHECK) {
				await this.#ctx.firmware.autoUpdate(session.deviceId);
			} else {
				const result = decodeCommandResult(plaintext);
				await this.#ctx.commands.handleResult(session.deviceId, result.counter, result.result);
			}
		} catch (error) {
			if (telemetry) this.#stopAcks(session);
			throw error;
		}
	}

	/**
	 * Points of an authenticated frame. One that can't be decoded (a format the server doesn't
	 * know) is discarded and confirmed: sending it again wouldn't help and would block the queue
	 * of the tracker
	 */
	#decodeTelemetry (deviceId: number, plaintext: Buffer, timestamp: number): Point[] {
		try {
			return decodeTelemetry(plaintext, timestamp);
		} catch (error) {
			this.#ctx.log.warn({ err: error, deviceId, component: "tracker" }, "Telemetry not decodable, discarded");
			return [];
		}
	}

	/**
	 * A TELEMETRY frame not saved: the next confirmations would cover it, so there are none on
	 * this connection. Closed: the tracker connects again and sends the points not confirmed
	 */
	#stopAcks (session: Session): void {
		session.acksStopped = true;
		session.rejected = true;
		session.socket.close(1011, "not saved");
	}

	/**
	 * TELEMETRY_ACK with the counter of the last frame handled, after the database write, when
	 * no other frame is queued (`waiting`): right away for a parking, heartbeat or alarm point
	 * (the tracker waits for it before sleeping) and for the first frame of the connection, at
	 * most every ackIntervalMs while it drives (a timer sends the one due), every
	 * ACK_EVERY_FRAMES frames in any case (offline queue). About 90-130 bytes on the SIM each.
	 */
	async #acknowledge (session: Session, waiting: number): Promise<void> {
		const { imei, deviceId } = session;
		if (session.unacked === 0 || session.acksStopped || !imei || !deviceId || !this.#open(session)) return;
		if (session.unacked < ACK_EVERY_FRAMES) {
			if (waiting > 0) return;
			const due = session.ackedAt + this.#options.ackIntervalMs - Date.now();
			if (!session.urgent && due > 0) {
				// The timer joins the queue of the frames: the confirmation follows the writes
				session.ackTimer ??= setTimeout(() => {
					session.ackTimer = null;
					session.queue = session.queue.then(() => this.#acknowledge(session, session.queued));
				}, due);
				return;
			}
		}
		if (session.ackTimer) clearTimeout(session.ackTimer);
		session.ackTimer = null;
		try {
			const ack = await this.#ctx.commands.buildTelemetryAck(deviceId, imei, session.telemetry);
			if (!this.#open(session)) return;
			session.socket.send(ack, { binary: true });
			session.unacked = 0;
			session.urgent = false;
			session.ackedAt = Date.now();
			await this.#traffic(deviceId, TYPE.TELEMETRY_ACK, false, ack.length);
		} catch (error) {
			// Not confirmed: a later TELEMETRY_ACK covers these frames, or the tracker sends them again
			this.#ctx.log.error({ err: error, deviceId, component: "tracker" }, "Telemetry confirmation failed");
		}
	}

	/** First frame: an authenticated HELLO, anything else closes the connection */
	async #authenticate (session: Session, payload: Buffer): Promise<void> {
		let info: ReturnType<typeof decodeHello> | null = null;
		let imei = "";
		let hello = 0;
		try {
			const frame = payload.length <= MAX_FRAME_SIZE ? parseFrame(payload) : null;
			if (frame?.type === TYPE.HELLO && frame.imei && IMEI_PATTERN.test(frame.imei)) {
				const plaintext = decryptFrame(frame, this.#ctx.secrets.deviceKey(frame.imei));
				if (plaintext) {
					info = decodeHello(plaintext);
					imei = frame.imei;
					hello = frame.counter;
				}
			}
		} catch {
			// Malformed: same answer as a wrong key
		}
		if (!info) {
			clearTimeout(session.timer);
			this.#fail(session, "Invalid HELLO");
			return;
		}
		this.#settle(session);
		// All the places taken: a tracker connecting again replaces its own connection, a new
		// one comes back later (not a failure)
		if (this.#trackers.size >= this.#options.maxClients && !this.#trackers.has(imei)) {
			clearTimeout(session.timer);
			session.rejected = true;
			session.socket.close(1013, "try again later");
			this.#ctx.log.warn({ max: this.#options.maxClients, component: "tracker" }, "Tracker refused: all the places taken");
			return;
		}

		session.imei = imei;
		this.#alive(session);
		// A new connection of the same tracker replaces the old one
		const previous = this.#trackers.get(imei);
		this.#trackers.set(imei, session);
		previous?.socket.close(4000, "replaced");
		await this.#onHello(session, imei, info, hello, payload.length);
	}

	async #traffic (deviceId: number, type: number, uplink: boolean, bytes: number): Promise<void> {
		await this.#ctx.sql`INSERT INTO traffic (time, device_id, frame_type, uplink, bytes) VALUES (now(), ${deviceId}, ${type}, ${uplink}, ${bytes})`;
	}

	async #onHello (session: Session, imei: string, info: ReturnType<typeof decodeHello>, hello: number, bytes: number): Promise<void> {
		const { sql, hub, log } = this.#ctx;
		const [device] = await sql<{ id: number; first: boolean; offline_notified: boolean }[]>`
			WITH previous AS (SELECT registered_at, offline_notified FROM devices WHERE imei = ${imei})
			INSERT INTO devices (imei, manufacturer, model, revision, firmware, features, registered_at, last_seen_at)
			VALUES (${imei}, ${info.manufacturer.slice(0, 100)}, ${info.model.slice(0, 100)}, ${info.revision.slice(0, 100)},
				${info.firmware.slice(0, 50)}, ${info.features % 2 ** 31}, now(), now())
			ON CONFLICT (imei) DO UPDATE SET manufacturer = excluded.manufacturer, model = excluded.model,
				revision = excluded.revision, firmware = excluded.firmware, features = excluded.features,
				registered_at = COALESCE(devices.registered_at, now()), last_seen_at = now(), offline_notified = false, link_lost_at = NULL
			RETURNING id, (SELECT registered_at FROM previous) IS NULL AS first,
				COALESCE((SELECT offline_notified FROM previous), false) AS offline_notified`;
		if (!device) return;

		session.deviceId = device.id;
		// Frame type 0 = a connection (its cost is estimated by the analysis)
		await this.#traffic(device.id, 0, true, 0);
		await this.#traffic(device.id, TYPE.HELLO, true, bytes);

		// The counter of the HELLO makes the ACK fresh: the tracker trusts its time also backwards
		const ack = await this.#ctx.commands.buildAck(device.id, imei, hello);
		if (!this.#open(session)) return;
		session.socket.send(ack, { binary: true });
		await this.#traffic(device.id, TYPE.ACK, false, ack.length);
		log.info({ deviceId: device.id, imei, firmware: info.firmware }, "Tracker connected");

		const lastSeenAt = new Date();
		hub.toDevice(device.id, { type: "device", deviceId: device.id, online: true, lastSeenAt, firmware: info.firmware },
			{ type: "device", deviceId: device.id, online: true, lastSeenAt });
		if (device.first) hub.toDevice(device.id, { type: "registered", deviceId: device.id });
		// A notification that fails must not leave the tracker without commands
		if (device.offline_notified) await this.#afterSave(device.id, () => this.#ctx.notifier.notifyDevice(device.id, "online", new Date()));
		await this.#afterSave(device.id, () => checkTheftMode(this.#ctx, device.id, info.features));
		// Ready only now: a command created meanwhile is sent once, by this flush
		session.ready = true;
		await this.#ctx.commands.flush(device.id);
		await this.#ctx.firmware.onHello(device.id, info.firmware);
	}

	/** A window of the image of the pending update, in chunks */
	async #onFirmwareRequest (session: Session, deviceId: number, payload: Buffer): Promise<void> {
		const { offset, length } = decodeFirmwareRequest(payload);
		const image = await this.#ctx.firmware.pendingImage(deviceId);
		if (!image) {
			// Cancelled, or its image deleted: an empty chunk tells the tracker to stop asking
			const end = encodeFirmwareChunk(offset, Buffer.alloc(0));
			if (this.#open(session)) session.socket.send(end, { binary: true });
			await this.#traffic(deviceId, TYPE.FW_REQUEST, true, payload.length);
			await this.#traffic(deviceId, TYPE.FW_CHUNK, false, end.length);
			return;
		}
		if (length < 1 || length > FW_MAX_WINDOW || offset + length > image.length) throw new ProtocolError("Invalid firmware window");
		const traffic: { time: Date; device_id: number; frame_type: number; uplink: boolean; bytes: number }[] =
			[{ time: new Date(), device_id: deviceId, frame_type: TYPE.FW_REQUEST, uplink: true, bytes: payload.length }];
		for (let start = offset; start < offset + length; start += FW_CHUNK_SIZE) {
			if (!this.#open(session)) return;
			const chunk = encodeFirmwareChunk(start, image.subarray(start, Math.min(start + FW_CHUNK_SIZE, offset + length)));
			session.socket.send(chunk, { binary: true });
			traffic.push({ time: new Date(), device_id: deviceId, frame_type: TYPE.FW_CHUNK, uplink: false, bytes: chunk.length });
		}
		await this.#ctx.sql`INSERT INTO traffic ${this.#ctx.sql(traffic)}`;
		await this.#ctx.firmware.progress(deviceId, offset + length);
	}

	async #onTelemetry (imei: string, current: number, decoded: Point[]): Promise<void> {
		const { sql, notifier, config } = this.#ctx;
		const now = Date.now();
		const points = decoded.filter(point => validPoint(point, now, config.RETENTION_DAYS));
		if (points.length === 0) return;

		// Kept without a network, the points may be of another car or of the previous owner. The
		// ones of no vehicle are discarded and confirmed, or the tracker would send them forever
		const vehicles = await vehiclesAt(sql, imei, current, points.map(point => point.time));
		const byVehicle = new Map<number, Point[]>();
		points.forEach((point, i) => {
			const vehicle = vehicles[i];
			if (vehicle != null) byVehicle.set(vehicle, [...byVehicle.get(vehicle) ?? [], point]);
		});
		// All saved before any notification: a failure there closes the connection
		const saved: { vehicle: number; rows: PositionRow[]; fresh: Set<number> }[] = [];
		for (const [vehicle, own] of byVehicle) saved.push({ vehicle, ...await this.#save(vehicle, own) });

		const [state] = await sql<{ offline_notified: boolean }[]>`
			UPDATE devices SET last_seen_at = now(), offline_notified = false
			WHERE id = ${current} RETURNING (SELECT offline_notified FROM devices WHERE id = ${current}) AS offline_notified`;
		// From here on the points are saved: a failure is logged and the frame is confirmed
		// anyway (sent again, its points would hit the primary key). Each step on its own: a
		// notification that fails doesn't stop the alarms of the next points
		if (state?.offline_notified) await this.#afterSave(current, () => notifier.notifyDevice(current, "online", new Date()));
		for (const { vehicle, rows, fresh } of saved) await this.#onSaved(vehicle, rows, fresh);
	}

	/** Points of a vehicle in the database, with the events to tell; fresh: the times of the ones with something new */
	async #save (deviceId: number, points: Point[]): Promise<{ rows: PositionRow[]; fresh: Set<number> }> {
		const { sql } = this.#ctx;
		const rows = mergeSeconds(points.map(point => positionRow(deviceId, point)));
		const store = (batch: PositionRow[]) => sql.begin(async tx => {
			// Points sent again (a confirmation lost) or replayed hit the primary key (device_id, time)
			// and are skipped: the frame is confirmed anyway
			const inserted = await tx<{ time: Date }[]>`
				INSERT INTO positions ${tx(batch)} ON CONFLICT (device_id, time) DO NOTHING RETURNING time`;
			const added = new Map(inserted.map(row => [row.time.getTime(), batch.find(item => item.time.getTime() === row.time.getTime())!.events]));
			const again = batch.filter(row => !added.has(row.time.getTime()) && (row.events !== 0 || row.status === STATUS.ENGINE_OFF));
			for (const [time, events] of await this.#join(tx, deviceId, again)) added.set(time, events);
			await Alarms.queue(tx, deviceId, batch.flatMap(row => added.has(row.time.getTime()) ? [{ ...row, events: added.get(row.time.getTime())! }] : []));
			return [...added.keys()];
		});
		try {
			return { rows, fresh: new Set(await store(rows)) };
		} catch (error) {
			if (!isDataError(error)) throw error;
			// A value the columns refuse: sent again it would be refused again, and the queue of the
			// tracker (alarms included) would never move. Only that point is discarded
			const fresh = new Set<number>();
			for (const row of rows) {
				try {
					for (const time of await store([row])) fresh.add(time);
				} catch (reason) {
					if (!isDataError(reason)) throw reason;
					this.#ctx.log.warn({ err: reason, deviceId, component: "tracker" }, "Point refused by the database, discarded");
				}
			}
			return { rows, fresh };
		}
	}

	/**
	 * Points whose second is already taken by another one: the events that weren't there and the
	 * engine off are added to it. The new events by time (0: only the engine off); nothing for a
	 * point sent again
	 */
	async #join (tx: Tx, deviceId: number, points: PositionRow[]): Promise<Map<number, number>> {
		const added = new Map<number, number>();
		if (points.length === 0) return added;
		// Two connections of the same tracker for a moment: one at a time, or both would tell the event
		await tx`SELECT pg_advisory_xact_lock(${JOIN_LOCK}, ${deviceId})`;
		const stored = await tx<{ time: Date; events: number; status: number }[]>`
			SELECT time, events, status FROM positions WHERE device_id = ${deviceId} AND time = ANY (${points.map(point => point.time)}::timestamptz[])`;
		const known = new Map(stored.map(row => [row.time.getTime(), row]));
		for (const { time, events, status } of points) {
			const before = known.get(time.getTime());
			if (!before) continue;
			const missing = events & ~before.events;
			const off = status === STATUS.ENGINE_OFF && before.status === STATUS.MOVING;
			if (missing === 0 && !off) continue;
			await tx`
				UPDATE positions SET events = events | ${missing}::smallint, status = ${off ? status : before.status}
				WHERE device_id = ${deviceId} AND time = ${time}`;
			// The day may be summarized already
			await tx`
				INSERT INTO daily_pending (device_id, since) SELECT ${deviceId}, ${time} WHERE ${time} < now() - interval '2 days'
				ON CONFLICT (device_id) DO UPDATE SET since = LEAST(daily_pending.since, excluded.since)`;
			added.set(time.getTime(), missing);
		}
		return added;
	}

	/** Realtime, notifications, areas, parking and widgets of the points just saved of a vehicle */
	async #onSaved (deviceId: number, rows: PositionRow[], fresh: Set<number>): Promise<void> {
		const { hub, alarms } = this.#ctx;
		for (const row of rows) {
			if (!fresh.has(row.time.getTime())) continue;
			hub.toDevice(deviceId, { type: "position", deviceId, position: row }, { type: "position", deviceId, position: viewerPosition(row) }, row.time);
			// With a GNSS fix the cell only tells the country (cells of OpenCelliD to download)
			if (row.cell_id !== null && row.stale) this.#cells.resolve({ mcc: row.mcc!, mnc: row.mnc!, area: row.cell_area!, id: row.cell_id });
			else if (row.cell_id !== null) this.#cells.seen(row.mcc!);
		}
		// In the background when it takes long (addresses, many people): the tracker waits for the
		// confirmation awake, and what is still to be told is in the database
		// A point sent again too: its alarm may be still there, after a stop of the server
		if (rows.some(row => row.events !== 0)) {
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([alarms.run(deviceId), new Promise(resolve => { timer = setTimeout(resolve, ALARMS_WAIT_MS); })]);
			clearTimeout(timer);
		}
		// Every point of the frame, not only the new ones: the areas go on from the last point
		// they checked (checked_at), so a frame sent again after a failure is evaluated, and the
		// points already seen are skipped (the speed and hours of the trips as well). The proposal
		// of a parking is sent once anyway
		await this.#afterSave(deviceId, () => this.#ctx.geofences.evaluate(deviceId, rows));
		await this.#afterSave(deviceId, () => promptParking(this.#ctx, deviceId, rows));
		await this.#afterSave(deviceId, () => detectTowed(this.#ctx, deviceId, rows));
		await this.#afterSave(deviceId, () => alertDriving(this.#ctx, deviceId, rows));
		// The widgets that show the car: at once for the engine off, alarms and crashes
		const added = rows.filter(row => fresh.has(row.time.getTime()));
		if (added.length > 0) {
			const urgent = added.some(row => row.status === STATUS.ENGINE_OFF || (row.events & (EVENT.CAR_ALARM | EVENT.CAR_ALARM_END | EVENT.CRASH)) !== 0);
			this.#ctx.widgets.touch(deviceId, urgent);
		}
	}

	/** Work after the points are saved: a failure goes to the log, the frame stays confirmed */
	async #afterSave (deviceId: number, work: () => Promise<unknown>): Promise<void> {
		try {
			await work();
		} catch (error) {
			this.#ctx.log.error({ err: error, deviceId, component: "tracker" }, "Work after the telemetry failed");
		}
	}

	/**
	 * Shutdown, before the database closes: the trackers are asked to come back later, the
	 * frames already received are saved (at most drainMs), then the connections end
	 */
	async close (): Promise<void> {
		clearInterval(this.#sweeper);
		this.#closing = true;
		for (const session of this.#sockets) {
			clearTimeout(session.timer);
			// Frames the tracker sent before it sees the close are still queued and saved
			session.socket.close(1001, "shutting down");
		}
		const deadline = Date.now() + this.#options.drainMs;
		while (this.#busy.size > 0 && Date.now() < deadline) {
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([
				Promise.allSettled([...this.#busy].map(session => session.queue)),
				new Promise(resolve => timer = setTimeout(resolve, deadline - Date.now()))
			]);
			clearTimeout(timer);
		}
		if (this.#busy.size > 0) {
			this.#stopped = true;
			const frames = [...this.#busy].reduce((sum, session) => sum + session.queued, 0);
			this.#ctx.log.warn({ frames, component: "tracker" }, "Tracker frames not saved at shutdown");
		}
		for (const session of this.#sockets) session.socket.terminate();
	}
}
