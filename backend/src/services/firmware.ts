import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { DeviceSecrets } from "../crypto/device.ts";
import type { Sql } from "../db.ts";
import { FW_STATUS, MAX_SIGNATURE_SIZE, TYPE, encodeFirmwareOffer, losesHardware } from "../protocol/protocol.ts";
import type { FirmwareOffer } from "../protocol/protocol.ts";
import type { Commands, Downlink } from "./commands.ts";
import type { Hub } from "./hub.ts";

// Firmware updates over the air. The images come from the releases of the repository
// (src/services/releases.ts) or from the administrator (npm run firmware); the owner of a
// tracker installs a newer one of the same variant, or the tracker asks for it once a day
// (UPDATE_CHECK, builds with AUTO_UPDATE) when the owner allows the automatic updates. The
// offer is sent after the ACK of every connection until the HELLO reports the new version:
// a download interrupted by a lost connection resumes from the bytes already sent.

export const DEFAULT_VARIANT = "default";
// Largest application partition of a 4 MB flash with OTA (min_spiffs: 1.9 MB)
export const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const ESP_IMAGE_MAGIC = 0xe9;
// Stable versions only: the images of a pre-release (X.Y.Z-rc.N) are not published nor accepted, the
// trackers refuse them (validFirmwareVersion of firmware/signature.cpp)
export const VERSION_PATTERN = /^\d{1,4}(\.\d{1,4}){0,3}$/;
export const VARIANT_PATTERN = /^[a-z0-9_-]{1,30}$/;
/** Images kept per variant by the hourly cleanup, the newest versions */
export const IMAGES_KEPT = 3;
/** Downloads of an image out of time (weak network) before the automatic updates give up on it */
export const MAX_TIMEOUTS = 5;

const STATUS_NAMES: Record<number, string> = {
	[FW_STATUS.INSTALLED]: "installed",
	[FW_STATUS.BAD_HASH]: "bad_hash",
	[FW_STATUS.WRITE_FAILED]: "write_failed",
	[FW_STATUS.TOO_BIG]: "too_big",
	[FW_STATUS.TIMEOUT]: "timeout",
	[FW_STATUS.REFUSED]: "refused"
};

export class FirmwareError extends Error {
	readonly code: string;

	constructor (code: string, message: string) {
		super(message);
		this.code = code;
	}
}

/** "2.3.0+lilygo" → version 2.3.0, variant lilygo; without "+": the default variant */
export function splitFirmware (firmware: string): { version: string; variant: string } {
	const plus = firmware.indexOf("+");
	if (plus < 0) return { version: firmware, variant: DEFAULT_VARIANT };
	return { version: firmware.slice(0, plus), variant: firmware.slice(plus + 1) || DEFAULT_VARIANT };
}

/**
 * Numeric comparison of dotted versions: 2.10 > 2.9; text that isn't a number counts 0. A
 * pre-release comes before its stable version: 1.1.0-rc.2 < 1.1.0-rc.10 < 1.1.0 (the same order
 * as isNewerVersion of the app)
 */
export function compareVersions (a: string, b: string): number {
	const [pa, rcA] = versionParts(a);
	const [pb, rcB] = versionParts(b);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const delta = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (delta !== 0) return Math.sign(delta);
	}
	return rcA === rcB ? 0 : rcA < rcB ? -1 : 1;
}

/** "1.1.0-rc.2" → numbers 1, 1, 0 and pre-release 2; a stable version comes after all of them */
function versionParts (version: string): [number[], number] {
	const [numbers = "", rc] = version.split("-rc.");
	return [numbers.split(".").map(part => Number.parseInt(part, 10) || 0), rc === undefined ? Infinity : Number.parseInt(rc, 10) || 0];
}

export interface FirmwareUpdate {
	/** Started by the tracker (UPDATE_CHECK), not by the owner */
	automatic: boolean;
	firmwareId: number;
	version: string;
	size: number;
	sent: number;
	status: string | null;
	requestedAt: Date;
	finishedAt: Date | null;
}

interface PendingRow {
	firmware_id: number;
	version: string;
	size: number;
	sha256: Buffer;
	signature?: Buffer | null;
	sent: number;
	status: string | null;
	requested_at: Date;
	finished_at: Date | null;
	automatic?: boolean;
	official?: boolean;
}

/** DER SEQUENCE of the two integers r and s of an ECDSA P-256 signature */
const isSignature = (data: Buffer): boolean => data.length >= 8 && data.length <= MAX_SIGNATURE_SIZE && data[0] === 0x30;

export class Firmware {
	readonly #sql: Sql;
	readonly #secrets: DeviceSecrets;
	readonly #commands: Commands;
	readonly #hub: Hub;
	readonly #log: FastifyBaseLogger;
	#downlink: Downlink | null = null;
	// Images being downloaded: one in memory is enough (a few trackers at a time)
	#cached: { id: number; data: Buffer } | null = null;

	constructor (sql: Sql, secrets: DeviceSecrets, commands: Commands, hub: Hub, log: FastifyBaseLogger) {
		this.#sql = sql;
		this.#secrets = secrets;
		this.#commands = commands;
		this.#hub = hub;
		this.#log = log;
	}

	setDownlink (downlink: Downlink): void {
		this.#downlink = downlink;
	}

	/**
	 * New image: an ESP32 application binary, version and variant as reported by the HELLO.
	 * signature: ECDSA P-256 (DER) of the manifest of variant, version and SHA-256 of the image
	 * (firmware/sign.sh), made by the release pipeline; checked by the trackers that have the
	 * public key, here only its shape. Signed for another variant or version, the tracker
	 * refuses it (status refused).
	 */
	async upload (data: Buffer, version: string, variant: string, notes = "", releaseUrl = "",
		signature: Buffer | null = null): Promise<{ id: number; sha256: string }> {
		if (!VERSION_PATTERN.test(version)) throw new FirmwareError("invalid_version", "Version like 2.3.0");
		if (!VARIANT_PATTERN.test(variant)) throw new FirmwareError("invalid_variant", "Variant of lower case letters, digits, - and _");
		if (data.length < 256 || data[0] !== ESP_IMAGE_MAGIC) throw new FirmwareError("invalid_image", "Not an ESP32 application image");
		if (data.length > MAX_IMAGE_SIZE) throw new FirmwareError("image_too_big", `At most ${MAX_IMAGE_SIZE} bytes`);
		if (signature && !isSignature(signature)) {
			throw new FirmwareError("invalid_signature", "Not an ECDSA P-256 signature (DER)");
		}
		const sha256 = createHash("sha256").update(data).digest();
		const [row] = await this.#sql<{ id: number }[]>`
			INSERT INTO firmware_images (version, variant, size, sha256, data, notes, release_url, signature)
			VALUES (${version}, ${variant}, ${data.length}, ${sha256}, ${data}, ${notes.slice(0, 500)}, ${releaseUrl.slice(0, 300)}, ${signature})
			ON CONFLICT (version, variant) DO NOTHING RETURNING id`;
		if (!row) throw new FirmwareError("version_exists", `Version ${version} of ${variant} already uploaded`);
		return { id: row.id, sha256: sha256.toString("hex") };
	}

	/**
	 * Signature of an image stored without it, only for the same bytes. The trackers with the public
	 * key had refused it: their failed update is forgotten, so that it's tried again
	 */
	async addSignature (data: Buffer, version: string, variant: string, signature: Buffer): Promise<boolean> {
		if (!isSignature(signature)) return false;
		return this.#sql.begin(async tx => {
			const [image] = await tx<{ id: number }[]>`
				UPDATE firmware_images SET signature = ${signature}
				WHERE version = ${version} AND variant = ${variant} AND signature IS NULL
					AND sha256 = ${createHash("sha256").update(data).digest()} RETURNING id`;
			if (!image) return false;
			await tx`DELETE FROM firmware_updates WHERE firmware_id = ${image.id} AND finished_at IS NOT NULL AND status IS DISTINCT FROM 'done'`;
			return true;
		});
	}

	async list (): Promise<readonly unknown[]> {
		return this.#sql`
			SELECT i.id, i.version, i.variant, i.size, encode(i.sha256, 'hex') AS sha256, i.notes, i.release_url AS "releaseUrl",
				i.created_at AS "createdAt",
				(SELECT count(*)::int FROM firmware_updates u WHERE u.firmware_id = i.id AND u.finished_at IS NULL) AS pending
			FROM firmware_images i ORDER BY i.created_at DESC`;
	}

	/**
	 * Old images (about 1.5 MB each, in every dump of the database) removed by the hourly job:
	 * the newest IMAGES_KEPT of each variant stay, and every image with an update in progress.
	 * A tracker only installs newer versions, so the older ones are never offered again.
	 */
	async prune (): Promise<number> {
		type Image = { id: number; version: string; variant: string };
		const byVariant = new Map<string, Image[]>();
		for (const image of await this.#sql<Image[]>`SELECT id, version, variant FROM firmware_images`) {
			byVariant.set(image.variant, [...byVariant.get(image.variant) ?? [], image]);
		}
		const old = [...byVariant.values()].flatMap(list => list.sort((a, b) => compareVersions(b.version, a.version)).slice(IMAGES_KEPT).map(image => image.id));
		if (old.length === 0) return 0;
		const deleted = await this.#sql<Image[]>`
			DELETE FROM firmware_images i WHERE id = ANY (${old})
				AND NOT EXISTS (SELECT 1 FROM firmware_updates u WHERE u.firmware_id = i.id AND u.finished_at IS NULL)
			RETURNING id, version, variant`;
		for (const image of deleted) {
			if (this.#cached?.id === image.id) this.#cached = null;
			this.#log.info({ version: image.version, variant: image.variant }, "Old firmware image removed");
		}
		return deleted.length;
	}

	async remove (id: number): Promise<boolean> {
		const deleted = await this.#sql`DELETE FROM firmware_images WHERE id = ${id}`;
		if (this.#cached?.id === id) this.#cached = null;
		return deleted.count === 1;
	}

	/**
	 * Images of a variant newer than a version, newest first. Not the official ones for a
	 * tracker whose hardware options they would drop (its HELLO, losesHardware)
	 */
	async newer (version: string, variant: string, features = 0): Promise<{ id: number; version: string; size: number; notes: string; releaseUrl: string; createdAt: Date }[]> {
		const images = await this.#sql<{ id: number; version: string; size: number; notes: string; releaseUrl: string; createdAt: Date }[]>`
			SELECT id, version, size, notes, release_url AS "releaseUrl", created_at AS "createdAt" FROM firmware_images
			WHERE variant = ${variant} AND (${!losesHardware(features)} OR NOT ${this.#official()})`;
		return images.filter(image => compareVersions(image.version, version) > 0).sort((a, b) => compareVersions(b.version, a.version));
	}

	/** From a release of the repository (src/services/releases.ts) */
	#official () {
		return this.#sql`(release_url <> '' OR signature IS NOT NULL)`;
	}

	/** Versions newer than the one of the tracker, same variant, the last update, automatic updates */
	async state (deviceId: number, firmware: string) {
		const { version, variant } = splitFirmware(firmware);
		const [device] = await this.#sql<{ auto_update: boolean; update_checked_at: Date | null; features: number }[]>`
			SELECT auto_update, update_checked_at, features FROM devices WHERE id = ${deviceId}`;
		return {
			version,
			variant,
			available: await this.newer(version, variant, device!.features),
			// Its hardware options aren't saved in it: the official images aren't offered
			customBuild: losesHardware(device!.features),
			update: await this.#update(deviceId),
			autoUpdate: device!.auto_update,
			// Builds with AUTO_UPDATE ask every day: when they last did
			updateCheckedAt: device!.update_checked_at
		};
	}

	/** The owner allows or stops the automatic updates of a tracker */
	async setAutoUpdate (deviceId: number, enabled: boolean): Promise<void> {
		await this.#sql`UPDATE devices SET auto_update = ${enabled} WHERE id = ${deviceId}`;
	}

	/** The owner installs an image: offered now if the tracker is connected, else at the next connection */
	async request (deviceId: number, firmware: string, firmwareId: number, userId: number): Promise<FirmwareUpdate> {
		const { version, variant } = splitFirmware(firmware);
		const [image] = await this.#sql<{ version: string; variant: string; official: boolean }[]>`
			SELECT version, variant, ${this.#official()} AS official FROM firmware_images WHERE id = ${firmwareId}`;
		const [device] = await this.#sql<{ features: number }[]>`SELECT features FROM devices WHERE id = ${deviceId}`;
		if (!image) throw new FirmwareError("not_found", "Firmware not found");
		if (image.variant !== variant) throw new FirmwareError("wrong_variant", `The tracker runs the ${variant} variant`);
		if (compareVersions(image.version, version) <= 0) throw new FirmwareError("not_newer", `The tracker already runs ${version}`);
		if (image.official && losesHardware(device?.features ?? 0)) {
			throw new FirmwareError("options_lost", "The official image would drop the hardware options of this tracker");
		}
		return this.#start(deviceId, firmwareId, userId);
	}

	/**
	 * Daily UPDATE_CHECK of a tracker: the newest image of its variant, if the owner allows
	 * the automatic updates. An image that already failed on this tracker isn't tried again
	 * (a rollback every day would cost more than a MB of SIM each time); one that ran out of time
	 * is, up to MAX_TIMEOUTS times: another day the network may be better.
	 */
	async autoUpdate (deviceId: number): Promise<number | null> {
		const [device] = await this.#sql<{ firmware: string; auto_update: boolean; features: number }[]>`
			UPDATE devices SET update_checked_at = now() WHERE id = ${deviceId} RETURNING firmware, auto_update, features`;
		if (!device?.auto_update) return null;
		const { version, variant } = splitFirmware(device.firmware);
		const [newest] = await this.newer(version, variant, device.features);
		// One already waiting is offered again; an automatic one leaves its place to a newer image
		const [waiting] = await this.#sql<{ firmware_id: number; automatic: boolean }[]>`
			SELECT firmware_id, automatic FROM firmware_updates WHERE device_id = ${deviceId} AND finished_at IS NULL`;
		if (waiting && (!newest || !waiting.automatic || waiting.firmware_id === newest.id)) return this.offer(deviceId);
		if (!newest) return null;
		const [failed] = await this.#sql`
			SELECT 1 FROM firmware_updates WHERE device_id = ${deviceId} AND firmware_id = ${newest.id} AND status IS DISTINCT FROM 'done'
				AND NOT (status IS NOT DISTINCT FROM 'timeout' AND timeouts < ${MAX_TIMEOUTS})`;
		if (failed) return null;
		this.#log.info({ deviceId, version: newest.version }, "Automatic firmware update");
		await this.#start(deviceId, newest.id, null);
		return newest.id;
	}

	async #start (deviceId: number, firmwareId: number, userId: number | null): Promise<FirmwareUpdate> {
		await this.#sql`
			INSERT INTO firmware_updates (device_id, firmware_id, requested_by, automatic) VALUES (${deviceId}, ${firmwareId}, ${userId}, ${userId === null})
			ON CONFLICT (device_id) DO UPDATE SET firmware_id = excluded.firmware_id, requested_by = excluded.requested_by, automatic = excluded.automatic,
				requested_at = now(), sent = 0, status = NULL, finished_at = NULL,
				timeouts = CASE WHEN firmware_updates.firmware_id = excluded.firmware_id AND excluded.automatic THEN firmware_updates.timeouts ELSE 0 END`;
		await this.offer(deviceId);
		const update = (await this.#update(deviceId))!;
		this.#event(deviceId, update);
		return update;
	}

	/** Stops a pending update (an image already installed is not undone) */
	async cancel (deviceId: number): Promise<boolean> {
		const deleted = await this.#sql`DELETE FROM firmware_updates WHERE device_id = ${deviceId} AND finished_at IS NULL`;
		if (deleted.count === 1) this.#event(deviceId, null);
		return deleted.count === 1;
	}

	/**
	 * After the ACK of a connection: the update is finished when the tracker reports the new
	 * version, failed when it rebooted after the installation with the old one (the
	 * bootloader rolled back), otherwise it's offered again. Returns the image offered.
	 */
	async onHello (deviceId: number, firmware: string): Promise<number | null> {
		const pending = await this.#pending(deviceId);
		if (!pending) return null;
		const { version } = splitFirmware(firmware);
		if (version === pending.version || pending.status === "installed") {
			const status = version === pending.version ? "done" : "not_applied";
			await this.#sql`UPDATE firmware_updates SET status = ${status}, finished_at = now() WHERE device_id = ${deviceId}`;
			this.#log.info({ deviceId, version, status }, "Firmware update finished");
			this.#event(deviceId, await this.#update(deviceId));
			return null;
		}
		return this.offer(deviceId);
	}

	/**
	 * Sends the offer if an update is pending and the tracker is connected. A signed image
	 * goes out twice: FW_OFFER for the trackers without the public key, then FW_OFFER_SIGNED
	 * for those with it (each one ignores the other type).
	 */
	async offer (deviceId: number): Promise<number | null> {
		const pending = await this.#pending(deviceId);
		const [device] = await this.#sql<{ imei: string | null; features: number }[]>`SELECT imei, features FROM devices WHERE id = ${deviceId}`;
		const imei = device?.imei;
		// Asked for before the tracker told its hardware options: the official image would drop them
		if (pending?.official && losesHardware(device?.features ?? 0)) {
			await this.cancel(deviceId);
			this.#log.warn({ deviceId, version: pending.version }, "Firmware update cancelled: the official image would drop the hardware options of the tracker");
			return null;
		}
		if (!pending || !imei || !this.#downlink?.isReady(imei)) return null;
		const offer = { size: pending.size, sha256: pending.sha256, version: pending.version };
		const offers: FirmwareOffer[] = pending.signature ? [offer, { ...offer, signature: pending.signature }] : [offer];
		for (const item of offers) {
			const counter = await this.#commands.nextCounter(deviceId);
			const frame = encodeFirmwareOffer(this.#secrets.deviceKey(imei), counter, Math.floor(Date.now() / 1000), item);
			if (!this.#downlink.send(imei, frame)) return null;
			const type = item.signature ? TYPE.FW_OFFER_SIGNED : TYPE.FW_OFFER;
			await this.#sql`INSERT INTO traffic (time, device_id, frame_type, uplink, bytes) VALUES (now(), ${deviceId}, ${type}, false, ${frame.length})`;
		}
		return pending.firmware_id;
	}

	/** Image of the update pending for a tracker, null when there is none */
	async pendingImage (deviceId: number): Promise<Buffer | null> {
		const pending = await this.#pending(deviceId);
		if (!pending) return null;
		if (this.#cached?.id !== pending.firmware_id) {
			const [row] = await this.#sql<{ data: Buffer }[]>`SELECT data FROM firmware_images WHERE id = ${pending.firmware_id}`;
			this.#cached = { id: pending.firmware_id, data: row!.data };
		}
		return this.#cached.data;
	}

	async progress (deviceId: number, sent: number): Promise<void> {
		await this.#sql`UPDATE firmware_updates SET sent = GREATEST(sent, ${sent}) WHERE device_id = ${deviceId} AND finished_at IS NULL`;
		const update = await this.#update(deviceId);
		if (update) this.#event(deviceId, update);
	}

	/** FW_RESULT: installed (the tracker reboots) or failed */
	async result (deviceId: number, code: number): Promise<void> {
		const status = STATUS_NAMES[code] ?? "failed";
		const finished = code !== FW_STATUS.INSTALLED;
		await this.#sql`
			UPDATE firmware_updates SET status = ${status}, finished_at = ${finished ? new Date() : null},
				timeouts = timeouts + ${code === FW_STATUS.TIMEOUT ? 1 : 0}
			WHERE device_id = ${deviceId} AND finished_at IS NULL`;
		this.#log.info({ deviceId, status }, "Firmware result");
		this.#event(deviceId, await this.#update(deviceId));
	}

	async #pending (deviceId: number): Promise<PendingRow | null> {
		const [row] = await this.#sql<PendingRow[]>`
			SELECT u.firmware_id, i.version, i.size, i.sha256, i.signature, u.sent, u.status, u.requested_at, u.finished_at, ${this.#official()} AS official
			FROM firmware_updates u JOIN firmware_images i ON i.id = u.firmware_id
			WHERE u.device_id = ${deviceId} AND u.finished_at IS NULL`;
		return row ?? null;
	}

	async #update (deviceId: number): Promise<FirmwareUpdate | null> {
		const [row] = await this.#sql<PendingRow[]>`
			SELECT u.firmware_id, i.version, i.size, u.sent, u.status, u.requested_at, u.finished_at, u.automatic
			FROM firmware_updates u JOIN firmware_images i ON i.id = u.firmware_id WHERE u.device_id = ${deviceId}`;
		if (!row) return null;
		return {
			automatic: row.automatic!,
			firmwareId: row.firmware_id,
			version: row.version,
			size: row.size,
			sent: row.sent,
			status: row.status,
			requestedAt: row.requested_at,
			finishedAt: row.finished_at
		};
	}

	/** Owner only: viewers don't see the firmware */
	#event (deviceId: number, update: FirmwareUpdate | null): void {
		this.#hub.toDevice(deviceId, { type: "firmware", deviceId, update });
	}
}
