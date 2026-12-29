/**
 * Binary protocol (v2) between the trackers and the server.
 * The firmware counterpart is firmware/protocol.cpp, the two must stay aligned
 * (firmware/test/cross-check.ts verifies it).
 *
 * Frame:
 *   u8      header       (VERSION << 4) | type
 *   ...     device ref   HELLO: IMEI as u64 LE, TELEMETRY / COMMAND_RESULT / UPDATE_CHECK: device id varint,
 *                        ACK / TELEMETRY_ACK / COMMAND / FW_OFFER*: nothing (the connection identifies the device)
 *   u32 LE  counter      never repeated with the same key (persisted by the device)
 *   u32 LE  timestamp    unix seconds (TELEMETRY: timestamp of the first point)
 *   ...     ciphertext   ChaCha20, AAD = all the bytes above
 *   8 B     tag          truncated Poly1305
 *
 * Nonce = counter (u32 LE) | timestamp (u32 LE) | direction (u32 LE, 0 uplink / 1 downlink)
 *
 * TELEMETRY plaintext, a list of points, every value is a delta from the previous point
 * (the first point starts from timestamp = header timestamp and all the other values = 0):
 *   u8      flags        bits 0-1 status, then FLAG_* for the optional fields
 *   varint  dt           seconds
 *   zigzag  dlat, dlon   1e-5 degrees
 *   zigzag  daltitude    meters                  (FLAG_ALTITUDE)
 *   zigzag  dpressure    hPa * 10                (FLAG_PRESSURE)
 *   zigzag  dtemperature °C * 10                 (FLAG_TEMPERATURE)
 *   varint  speed        km/h, absolute value    (FLAG_SPEED)
 *   u8      satellites   used in the fix         (FLAG_SATELLITES)
 *   u8      ext          more flags, EXT_*       (FLAG_EXTENDED)
 *   u8      signal       -dBm, cellular or WiFi  (EXT_SIGNAL)
 *   zigzag  dvoltage     vehicle battery, V * 100 (EXT_VOLTAGE)
 *   u8      events       EVENT_* bit mask        (EXT_EVENTS)
 *   varint  mcc, mnc     serving cell, absolute  (EXT_CELL)
 *   varint  area, cell   TAC/LAC and cell id
 *   -       stale        position of the last fix, the GNSS has no fix now (EXT_STALE)
 *   varint  count        optional fields (EXT_FIELDS), then for each one:
 *     varint  id         FIELD_*, never reused
 *     varint  length     bytes of the value (at most FIELD_MAX_LENGTH)
 *     ...     value      its format depends on the id
 * New data of the trackers goes in the optional fields: a server that doesn't know an id
 * skips its value, so a tracker updated before the server loses nothing. The flags above
 * are fixed: an unknown one has no length and stops the decoding of the frame.
 *
 * HELLO plaintext: manufacturer, model, revision, firmware as u8 length + bytes, then the optional
 *                  hardware as a varint of FEATURE_* (absent in the older firmware: none)
 * ACK plaintext:   device id varint, counter of the HELLO it answers varint. The echo makes the
 *                  ACK fresh (the counter of a HELLO is never repeated): the tracker takes its
 *                  timestamp as the server time also when it moves its clock back
 * TELEMETRY_ACK (server -> tracker) plaintext: counter of the last TELEMETRY frame of the
 *                  connection handled, varint: that frame and the ones before it on the same
 *                  connection are saved (or discarded for good: invalid points, not decodable).
 *                  Sent after the database write, one for several frames when more are queued.
 *                  The tracker keeps its points until then and sends them again on the next
 *                  connection: a point sent twice hits the primary key and is acknowledged again
 *
 * COMMAND (server -> tracker): a list of u8 command id + parameters,
 * durations relative to the frame timestamp. The tracker applies a counter only once and
 * only if greater than the last one: the server uses max(unix seconds, previous + 1).
 *   LIVE       varint seconds   every sample sent right away (0 stops)
 *   ANTITHEFT  varint seconds   alarms paused, e.g. at the mechanic (0 resumes)
 *   LOCATE     -                a position sent as soon as possible
 *   THEFT      varint seconds   stolen car: a position more often, also parked (0 ends). Only to
 *                               the trackers with FEATURE.THEFT
 * COMMAND_RESULT plaintext (tracker -> server): u32 counter of the command
 * frame + u8 RESULT
 *
 * Firmware update over the air, on the same connection:
 *   FW_OFFER (server -> tracker, sealed like a COMMAND, downlink counter): u32 size,
 *            32 B SHA-256 of the image, u8 length + version
 *   FW_OFFER_SIGNED: the same, then u8 length + ECDSA P-256 signature (DER) of the
 *            manifest "car-tracking-firmware\n<variant>\n<version>\n<SHA-256 hex>\n"
 *            (firmware/sign.sh), made by the release pipeline with the key of the official
 *            images. Sent with a FW_OFFER for the same image: the firmware with the public key
 *            (FIRMWARE_SIGNING_KEY) takes only the signed one and checks it with its own
 *            variant and the version of the offer, the builds without the key ignore the
 *            unknown type and take the FW_OFFER. Both take only versions newer than their own
 *            and answer FW_RESULT REFUSED otherwise
 *   FW_REQUEST (tracker -> server, plain): u8 header, u32 offset, u16 length (a window)
 *   FW_CHUNK (server -> tracker, plain): u8 header, u32 offset, data (FW_CHUNK_SIZE at most)
 *   FW_RESULT (tracker -> server, plain): u8 header, u8 FW_STATUS
 * Requests and chunks aren't sealed: the image has no secrets (the device key stays in the
 * NVS of the tracker) and the tracker installs it only if the SHA-256 of the authenticated
 * offer matches.
 *   UPDATE_CHECK (tracker -> server): no plaintext. Sent once a day by the builds with
 *            AUTO_UPDATE: the server answers with a FW_OFFER of the newest image of the
 *            variant, if the owner allows the automatic updates
 *
 * Type 11 was EXTRA (JSON of another board), removed: data of the vehicle go in the optional
 * fields of the points. Never reuse it.
 */
import { DIRECTION_DOWNLINK, DIRECTION_UPLINK, TAG_LENGTH, buildNonce, open, seal } from "../crypto/device.ts";

export const VERSION = 2;

export const TYPE = {
	HELLO: 1, TELEMETRY: 2, ACK: 3, COMMAND: 4, COMMAND_RESULT: 5, FW_OFFER: 6, FW_REQUEST: 7, FW_CHUNK: 8, FW_RESULT: 9, UPDATE_CHECK: 10,
	FW_OFFER_SIGNED: 12, TELEMETRY_ACK: 13
} as const;

/** Data of a FW_CHUNK, and largest window of a FW_REQUEST */
export const FW_CHUNK_SIZE = 1024;
export const FW_MAX_WINDOW = 32 * 1024;

/** FW_RESULT of the tracker */
// REFUSED: offer not taken by the tracker (signature not valid for its variant and that version,
// or a version not newer than the installed one)
export const FW_STATUS = { INSTALLED: 0, BAD_HASH: 1, WRITE_FAILED: 2, TOO_BIG: 3, TIMEOUT: 4, REFUSED: 5 } as const;

export const COMMAND = { LIVE: 1, ANTITHEFT: 2, LOCATE: 3, THEFT: 4 } as const;

export const RESULT = { OK: 0, UNKNOWN_COMMAND: 1, EXPIRED: 2 } as const;

export const STATUS = { MOVING: 0, ENGINE_OFF: 1, HEARTBEAT: 2, ALARM: 3 } as const;

// Why a point was recorded besides the regular tracking
// CAR_ALARM / CAR_ALARM_END: start and end of an alarm of the car's own anti-theft (its output
// wired to the tracker, never paused). CRASH: an impact above the threshold of the
// accelerometer (a crash while driving, a hit while parked). HARSH: a harsh braking,
// acceleration or turn just before the point (the sample before it is recorded too)
export const EVENT = {
	MOTION: 0x01, TILT: 0x02, POWER_LOST: 0x04, LOW_BATTERY: 0x08, CAR_ALARM: 0x10, CAR_ALARM_END: 0x20, CRASH: 0x40, HARSH: 0x80
} as const;
/** Events of the alarms (the points counted as alarms of the day): not the driving style */
export const ALARM_EVENTS = 0xff & ~EVENT.HARSH;

/**
 * Hardware of the tracker, in the HELLO. OPTIONS_SAVED: the options before it are in its memory, where
 * the official images find them (they are built with none). GNSS_EXTERNAL: no official image reads it
 */
export const FEATURE = { CAR_ALARM: 0x01, POWER_GOOD: 0x02, VOLTAGE: 0x04, IGNITION_LOW: 0x08, OPTIONS_SAVED: 0x10, GNSS_EXTERNAL: 0x20, THEFT: 0x40, THEFT_ACTIVE: 0x80 } as const;
/** The bits about the hardware: THEFT* tell what the firmware can do, and is doing */
const HARDWARE = 0x3f;

/** An official image would leave out some of its hardware: the siren, or every trip with an ignition active low */
export const losesHardware = (features: number): boolean =>
	(features & FEATURE.GNSS_EXTERNAL) !== 0 || ((features & HARDWARE) !== 0 && (features & FEATURE.OPTIONS_SAVED) === 0);

const FLAG_STATUS_MASK = 0x03;
const FLAG_ALTITUDE = 0x04;
const FLAG_PRESSURE = 0x08;
const FLAG_TEMPERATURE = 0x10;
const FLAG_SPEED = 0x20;
const FLAG_SATELLITES = 0x40;
const FLAG_EXTENDED = 0x80;

const EXT_SIGNAL = 0x01;
const EXT_VOLTAGE = 0x02;
const EXT_EVENTS = 0x04;
const EXT_CELL = 0x08;
const EXT_STALE = 0x10;
const EXT_FIELDS = 0x20;
const EXT_KNOWN = EXT_SIGNAL | EXT_VOLTAGE | EXT_EVENTS | EXT_CELL | EXT_STALE | EXT_FIELDS;

/** Optional fields of a point: none yet, the ids are assigned when a value is added */
export const FIELD_MAX_COUNT = 16;
export const FIELD_MAX_LENGTH = 64;

const COORDINATE_SCALE = 1e5;
const PRESSURE_SCALE = 10;
const TEMPERATURE_SCALE = 10;
const VOLTAGE_SCALE = 100;

export const MAX_FRAME_SIZE = 1024;

export class ProtocolError extends Error {}

export interface Cell {
	mcc: number;
	mnc: number;
	area: number;
	id: number;
}

export interface Point {
	time: Date;
	lat: number;
	lon: number;
	altitude: number | null;
	pressure: number | null;
	temperature: number | null;
	speed: number | null;
	satellites: number | null;
	signal: number | null;
	voltage: number | null;
	events: number;
	cell: Cell | null;
	stale: boolean;
	status: number;
	/** Optional fields by id, as they arrive (the known ones are read by the services) */
	fields?: Map<number, Buffer>;
}

export interface DeviceInfo {
	manufacturer: string;
	model: string;
	revision: string;
	firmware: string;
	/** FEATURE_* bits */
	features: number;
}

export interface Command {
	id: number;
	seconds?: number;
}

export interface Frame {
	type: number;
	imei?: string;
	deviceId?: number;
	counter: number;
	timestamp: number;
	aad: Buffer;
	ciphertext: Buffer;
	tag: Buffer;
}

class Reader {
	readonly #buffer: Buffer;
	offset: number;
	readonly #end: number;

	constructor (buffer: Buffer, offset = 0, end = buffer.length) {
		this.#buffer = buffer;
		this.offset = offset;
		this.#end = end;
	}

	get remaining (): number {
		return this.#end - this.offset;
	}

	#ensure (size: number): void {
		if (this.remaining < size) throw new ProtocolError("Truncated frame");
	}

	u8 (): number {
		this.#ensure(1);
		return this.#buffer[this.offset++]!;
	}

	u32 (): number {
		this.#ensure(4);
		const value = this.#buffer.readUInt32LE(this.offset);
		this.offset += 4;
		return value;
	}

	u64 (): bigint {
		this.#ensure(8);
		const value = this.#buffer.readBigUInt64LE(this.offset);
		this.offset += 8;
		return value;
	}

	varint (): number {
		let result = 0;
		for (let shift = 0; shift < 35; shift += 7) {
			const byte = this.u8();
			result += (byte & 0x7f) * 2 ** shift;
			if ((byte & 0x80) === 0) return result;
		}
		throw new ProtocolError("Invalid varint");
	}

	zigzag (): number {
		const value = this.varint();
		return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
	}

	bytes (size: number): Buffer {
		this.#ensure(size);
		const value = Buffer.from(this.#buffer.subarray(this.offset, this.offset + size));
		this.offset += size;
		return value;
	}

	string (): string {
		const size = this.u8();
		this.#ensure(size);
		const value = this.#buffer.subarray(this.offset, this.offset + size).toString("utf8");
		this.offset += size;
		return value;
	}
}

class Writer {
	readonly #bytes: number[] = [];

	u8 (value: number): void {
		this.#bytes.push(value & 0xff);
	}

	u32 (value: number): void {
		for (let i = 0; i < 4; i++) this.u8(Math.floor(value / 2 ** (8 * i)));
	}

	u64 (value: bigint | string): void {
		let big = BigInt(value);
		for (let i = 0; i < 8; i++) {
			this.u8(Number(big & 0xffn));
			big >>= 8n;
		}
	}

	varint (value: number): void {
		let v = value;
		while (v >= 0x80) {
			this.u8((v % 0x80) | 0x80);
			v = Math.floor(v / 0x80);
		}
		this.u8(v);
	}

	zigzag (value: number): void {
		this.varint(value >= 0 ? value * 2 : -value * 2 - 1);
	}

	bytes (value: Buffer): void {
		for (const byte of value) this.u8(byte);
	}

	string (value: string): void {
		const encoded = Buffer.from(value, "utf8").subarray(0, 255);
		this.u8(encoded.length);
		for (const byte of encoded) this.u8(byte);
	}

	toBuffer (): Buffer {
		return Buffer.from(this.#bytes);
	}
}

/** Parses the clear part of a frame, the payload stays encrypted */
export function parseFrame (buffer: Buffer): Frame {
	if (buffer.length > MAX_FRAME_SIZE) throw new ProtocolError("Invalid frame size");
	if (buffer.length < 1 + 8 + TAG_LENGTH) throw new ProtocolError("Truncated frame");

	const reader = new Reader(buffer, 0, buffer.length - TAG_LENGTH);
	const header = reader.u8();
	const version = header >> 4;
	const type = header & 0x0f;
	if (version !== VERSION) throw new ProtocolError(`Unsupported protocol version ${version}`);

	let imei: string | undefined;
	let deviceId: number | undefined;
	if (type === TYPE.HELLO) {
		imei = reader.u64().toString().padStart(15, "0");
	} else if (type === TYPE.TELEMETRY || type === TYPE.COMMAND_RESULT || type === TYPE.UPDATE_CHECK) {
		deviceId = reader.varint();
	} else if (type !== TYPE.ACK && type !== TYPE.TELEMETRY_ACK && type !== TYPE.COMMAND && type !== TYPE.FW_OFFER &&
		type !== TYPE.FW_OFFER_SIGNED) {
		throw new ProtocolError(`Unknown frame type ${type}`);
	}

	const counter = reader.u32();
	const timestamp = reader.u32();
	return {
		type,
		imei,
		deviceId,
		counter,
		timestamp,
		aad: buffer.subarray(0, reader.offset),
		ciphertext: buffer.subarray(reader.offset, buffer.length - TAG_LENGTH),
		tag: buffer.subarray(buffer.length - TAG_LENGTH)
	};
}

export function decryptFrame (frame: Frame, key: Buffer, direction = DIRECTION_UPLINK): Buffer | null {
	return open(key, buildNonce(frame.counter, frame.timestamp, direction), frame.aad, frame.ciphertext, frame.tag);
}

function sealFrame (key: Buffer, header: Writer, counter: number, timestamp: number, plaintext: Buffer, direction: number): Buffer {
	header.u32(counter);
	header.u32(timestamp);
	const aad = header.toBuffer();
	const { ciphertext, tag } = seal(key, buildNonce(counter, timestamp, direction), aad, plaintext);
	return Buffer.concat([aad, ciphertext, tag]);
}

function headerOf (type: number): Writer {
	const header = new Writer();
	header.u8((VERSION << 4) | type);
	return header;
}

export function decodeHello (plaintext: Buffer): DeviceInfo {
	const reader = new Reader(plaintext);
	const info = { manufacturer: reader.string(), model: reader.string(), revision: reader.string(), firmware: reader.string() };
	return { ...info, features: reader.remaining > 0 ? reader.varint() : 0 };
}

/** Used by tests and simulator, the firmware has its own implementation */
export function encodeHello (key: Buffer, imei: string, counter: number, timestamp: number, info: Omit<DeviceInfo, "features"> & { features?: number }): Buffer {
	const header = headerOf(TYPE.HELLO);
	header.u64(imei);

	const body = new Writer();
	body.string(info.manufacturer);
	body.string(info.model);
	body.string(info.revision);
	body.string(info.firmware);
	// Older firmware: no features at all
	if (info.features !== undefined) body.varint(info.features);
	return sealFrame(key, header, counter, timestamp, body.toBuffer(), DIRECTION_UPLINK);
}

export function decodeTelemetry (plaintext: Buffer, baseTimestamp: number): Point[] {
	const reader = new Reader(plaintext);
	const points: Point[] = [];
	let timestamp = baseTimestamp, lat = 0, lon = 0, altitude = 0, pressure = 0, temperature = 0, voltage = 0;

	while (reader.remaining > 0) {
		const flags = reader.u8();
		timestamp += reader.varint();
		lat += reader.zigzag();
		lon += reader.zigzag();

		const point: Point = {
			time: new Date(timestamp * 1000),
			lat: lat / COORDINATE_SCALE,
			lon: lon / COORDINATE_SCALE,
			altitude: null,
			pressure: null,
			temperature: null,
			speed: null,
			satellites: null,
			signal: null,
			voltage: null,
			events: 0,
			cell: null,
			stale: false,
			status: flags & FLAG_STATUS_MASK
		};

		if (flags & FLAG_ALTITUDE) {
			altitude += reader.zigzag();
			point.altitude = altitude;
		}
		if (flags & FLAG_PRESSURE) {
			pressure += reader.zigzag();
			point.pressure = pressure / PRESSURE_SCALE;
		}
		if (flags & FLAG_TEMPERATURE) {
			temperature += reader.zigzag();
			point.temperature = temperature / TEMPERATURE_SCALE;
		}
		if (flags & FLAG_SPEED) point.speed = reader.varint();
		if (flags & FLAG_SATELLITES) point.satellites = reader.u8();
		if (flags & FLAG_EXTENDED) {
			const ext = reader.u8();
			// Unknown fields have an unknown size: the rest of the frame can't be decoded
			if (ext & ~EXT_KNOWN) throw new ProtocolError(`Unknown extended flags ${ext}`);
			if (ext & EXT_SIGNAL) point.signal = -reader.u8();
			if (ext & EXT_VOLTAGE) {
				voltage += reader.zigzag();
				point.voltage = voltage / VOLTAGE_SCALE;
			}
			if (ext & EXT_EVENTS) point.events = reader.u8();
			if (ext & EXT_CELL) point.cell = { mcc: reader.varint(), mnc: reader.varint(), area: reader.varint(), id: reader.varint() };
			point.stale = (ext & EXT_STALE) !== 0;
			if (ext & EXT_FIELDS) point.fields = readFields(reader);
		}
		points.push(point);
	}
	return points;
}

function readFields (reader: Reader): Map<number, Buffer> {
	const count = reader.varint();
	if (count > FIELD_MAX_COUNT) throw new ProtocolError(`Too many optional fields ${count}`);
	const fields = new Map<number, Buffer>();
	for (let i = 0; i < count; i++) {
		const id = reader.varint();
		const length = reader.varint();
		if (length > FIELD_MAX_LENGTH) throw new ProtocolError(`Optional field ${id} too long`);
		fields.set(id, reader.bytes(length));
	}
	return fields;
}

/** Used by tests and simulator, the firmware has its own implementation */
export function encodeTelemetry (key: Buffer, deviceId: number, counter: number, points: Point[]): Buffer {
	if (points.length === 0) throw new ProtocolError("No points");
	const baseTimestamp = Math.floor(points[0]!.time.getTime() / 1000);

	const header = headerOf(TYPE.TELEMETRY);
	header.varint(deviceId);

	const body = new Writer();
	let timestamp = baseTimestamp, lat = 0, lon = 0, altitude = 0, pressure = 0, temperature = 0, voltage = 0;

	for (const point of points) {
		let ext = 0;
		if (point.signal != null) ext |= EXT_SIGNAL;
		if (point.voltage != null) ext |= EXT_VOLTAGE;
		if (point.events) ext |= EXT_EVENTS;
		if (point.cell) ext |= EXT_CELL;
		if (point.stale) ext |= EXT_STALE;
		if (point.fields?.size) ext |= EXT_FIELDS;

		let flags = point.status & FLAG_STATUS_MASK;
		if (point.altitude != null) flags |= FLAG_ALTITUDE;
		if (point.pressure != null) flags |= FLAG_PRESSURE;
		if (point.temperature != null) flags |= FLAG_TEMPERATURE;
		if (point.speed != null) flags |= FLAG_SPEED;
		if (point.satellites != null) flags |= FLAG_SATELLITES;
		if (ext) flags |= FLAG_EXTENDED;
		body.u8(flags);

		const pointTimestamp = Math.floor(point.time.getTime() / 1000);
		body.varint(pointTimestamp - timestamp);
		timestamp = pointTimestamp;

		const pointLat = Math.round(point.lat * COORDINATE_SCALE);
		const pointLon = Math.round(point.lon * COORDINATE_SCALE);
		body.zigzag(pointLat - lat);
		body.zigzag(pointLon - lon);
		lat = pointLat;
		lon = pointLon;

		if (point.altitude != null) {
			const value = Math.round(point.altitude);
			body.zigzag(value - altitude);
			altitude = value;
		}
		if (point.pressure != null) {
			const value = Math.round(point.pressure * PRESSURE_SCALE);
			body.zigzag(value - pressure);
			pressure = value;
		}
		if (point.temperature != null) {
			const value = Math.round(point.temperature * TEMPERATURE_SCALE);
			body.zigzag(value - temperature);
			temperature = value;
		}
		if (point.speed != null) body.varint(Math.round(point.speed));
		if (point.satellites != null) body.u8(point.satellites);
		if (ext) {
			body.u8(ext);
			if (point.signal != null) body.u8(-point.signal);
			if (point.voltage != null) {
				const value = Math.round(point.voltage * VOLTAGE_SCALE);
				body.zigzag(value - voltage);
				voltage = value;
			}
			if (point.events) body.u8(point.events);
			if (point.cell) {
				body.varint(point.cell.mcc);
				body.varint(point.cell.mnc);
				body.varint(point.cell.area);
				body.varint(point.cell.id);
			}
			if (point.fields?.size) {
				body.varint(point.fields.size);
				for (const [id, value] of point.fields) {
					body.varint(id);
					body.varint(value.length);
					body.bytes(value);
				}
			}
		}
	}
	return sealFrame(key, header, counter, baseTimestamp, body.toBuffer(), DIRECTION_UPLINK);
}

/** Answer to the HELLO with the counter `hello`: device id and server time */
export function encodeAck (key: Buffer, deviceId: number, counter: number, timestamp: number, hello: number): Buffer {
	const body = new Writer();
	body.varint(deviceId);
	body.varint(hello);
	return sealFrame(key, headerOf(TYPE.ACK), counter, timestamp, body.toBuffer(), DIRECTION_DOWNLINK);
}

/** Used by tests and simulator, the firmware has its own implementation */
export function decodeAck (plaintext: Buffer): { deviceId: number; hello: number } {
	const reader = new Reader(plaintext);
	return { deviceId: reader.varint(), hello: reader.varint() };
}

/** Confirmation of the TELEMETRY frames up to the counter `telemetry`, after they are saved */
export function encodeTelemetryAck (key: Buffer, counter: number, timestamp: number, telemetry: number): Buffer {
	const body = new Writer();
	body.varint(telemetry);
	return sealFrame(key, headerOf(TYPE.TELEMETRY_ACK), counter, timestamp, body.toBuffer(), DIRECTION_DOWNLINK);
}

/** Used by tests and simulator, the firmware has its own implementation */
export function decodeTelemetryAck (plaintext: Buffer): number {
	return new Reader(plaintext).varint();
}

export function encodeCommand (key: Buffer, counter: number, timestamp: number, commands: Command[]): Buffer {
	const body = new Writer();
	for (const command of commands) {
		body.u8(command.id);
		if (command.id === COMMAND.LIVE || command.id === COMMAND.ANTITHEFT || command.id === COMMAND.THEFT) {
			body.varint(Math.max(0, Math.round(command.seconds ?? 0)));
		} else if (command.id !== COMMAND.LOCATE) {
			throw new ProtocolError(`Unknown command ${command.id}`);
		}
	}
	return sealFrame(key, headerOf(TYPE.COMMAND), counter, timestamp, body.toBuffer(), DIRECTION_DOWNLINK);
}

/** Used by tests and simulator, the firmware has its own implementation */
export function decodeCommand (plaintext: Buffer): Command[] {
	const reader = new Reader(plaintext);
	const commands: Command[] = [];
	while (reader.remaining > 0) {
		const id = reader.u8();
		if (id === COMMAND.LIVE || id === COMMAND.ANTITHEFT || id === COMMAND.THEFT) {
			commands.push({ id, seconds: reader.varint() });
		} else if (id === COMMAND.LOCATE) {
			commands.push({ id });
		} else {
			throw new ProtocolError(`Unknown command ${id}`);
		}
	}
	return commands;
}

/** Used by tests and simulator, the firmware has its own implementation */
export function encodeCommandResult (key: Buffer, deviceId: number, counter: number, timestamp: number,
	commandCounter: number, result: number): Buffer {
	const header = headerOf(TYPE.COMMAND_RESULT);
	header.varint(deviceId);
	const body = new Writer();
	body.u32(commandCounter);
	body.u8(result);
	return sealFrame(key, header, counter, timestamp, body.toBuffer(), DIRECTION_UPLINK);
}

export function decodeCommandResult (plaintext: Buffer): { counter: number; result: number } {
	const reader = new Reader(plaintext);
	return { counter: reader.u32(), result: reader.u8() };
}

/** Used by tests and simulator, the firmware has its own implementation */
export function encodeUpdateCheck (key: Buffer, deviceId: number, counter: number, timestamp: number): Buffer {
	const header = headerOf(TYPE.UPDATE_CHECK);
	header.varint(deviceId);
	return sealFrame(key, header, counter, timestamp, Buffer.alloc(0), DIRECTION_UPLINK);
}

export interface FirmwareOffer {
	size: number;
	sha256: Buffer;
	version: string;
	/** ECDSA signature (DER) of the manifest (variant, version, SHA-256): FW_OFFER_SIGNED, without it FW_OFFER */
	signature?: Buffer;
}

/** A DER ECDSA P-256 signature is at most 72 bytes */
export const MAX_SIGNATURE_SIZE = 72;

export function encodeFirmwareOffer (key: Buffer, counter: number, timestamp: number, offer: FirmwareOffer): Buffer {
	const body = new Writer();
	body.u32(offer.size);
	body.bytes(offer.sha256);
	body.string(offer.version);
	if (offer.signature) {
		if (offer.signature.length > MAX_SIGNATURE_SIZE) throw new ProtocolError("Invalid firmware signature");
		body.u8(offer.signature.length);
		body.bytes(offer.signature);
	}
	const type = offer.signature ? TYPE.FW_OFFER_SIGNED : TYPE.FW_OFFER;
	return sealFrame(key, headerOf(type), counter, timestamp, body.toBuffer(), DIRECTION_DOWNLINK);
}

/** Used by tests and simulator, the firmware has its own implementation */
export function decodeFirmwareOffer (plaintext: Buffer, signed = false): FirmwareOffer {
	const reader = new Reader(plaintext);
	const offer: FirmwareOffer = { size: reader.u32(), sha256: reader.bytes(32), version: reader.string() };
	if (signed) offer.signature = reader.bytes(reader.u8());
	return offer;
}

/** Type of a plain frame (FW_REQUEST, FW_RESULT), null for the sealed ones */
export function plainType (buffer: Buffer): number | null {
	if (buffer.length < 1 || buffer[0]! >> 4 !== VERSION) return null;
	const type = buffer[0]! & 0x0f;
	return type === TYPE.FW_REQUEST || type === TYPE.FW_RESULT ? type : null;
}

export function decodeFirmwareRequest (buffer: Buffer): { offset: number; length: number } {
	if (buffer.length !== 7) throw new ProtocolError("Invalid FW_REQUEST");
	return { offset: buffer.readUInt32LE(1), length: buffer.readUInt16LE(5) };
}

/** Used by tests and simulator */
export function encodeFirmwareRequest (offset: number, length: number): Buffer {
	const buffer = Buffer.alloc(7);
	buffer[0] = (VERSION << 4) | TYPE.FW_REQUEST;
	buffer.writeUInt32LE(offset, 1);
	buffer.writeUInt16LE(length, 5);
	return buffer;
}

export function encodeFirmwareChunk (offset: number, data: Buffer): Buffer {
	const header = Buffer.alloc(5);
	header[0] = (VERSION << 4) | TYPE.FW_CHUNK;
	header.writeUInt32LE(offset, 1);
	return Buffer.concat([header, data]);
}

export function decodeFirmwareResult (buffer: Buffer): number {
	if (buffer.length !== 2) throw new ProtocolError("Invalid FW_RESULT");
	return buffer[1]!;
}

export { DIRECTION_DOWNLINK, DIRECTION_UPLINK };
