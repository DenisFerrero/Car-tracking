import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type { Sql } from "../db.ts";

// Files of the documents of the vehicles, encrypted in a folder of the server: the dumps of the
// database stay small and the copy off the server takes each file once.
//
// Every file has its own random key (AES-256-GCM), kept in the database wrapped with a key derived
// from CRYPTO_MASTER_KEY: the folder alone says nothing, and a document deleted loses its key at
// once. The name of the file is authenticated too: two files swapped in the folder don't open.
//
// The files without a document move to the "removed" folder and stay there REMOVED_DAYS: a
// database restored from a recent dump finds its files again.

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_USER_BYTES = 200 * 1024 * 1024;
export const REMOVED_DAYS = 30;
/** A file just written may still be waiting for its row */
const SETTLING_MS = 3600e3;

const KEY_CONTEXT = "car-tracking/documents/v1";
/** First byte of the files and of the wrapped keys */
const VERSION = 1;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const FILE_NAME = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type DocumentMime = "image/jpeg" | "image/png" | "image/webp" | "application/pdf";
export const EXTENSIONS: Record<DocumentMime, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };

/** Type of a file from its first bytes, whatever its name says; null: not accepted */
export function sniff (data: Buffer): DocumentMime | null {
	const starts = (bytes: number[], offset = 0) => data.length >= offset + bytes.length && bytes.every((byte, i) => data[offset + i] === byte);
	if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
	if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
	return null;
}

function seal (key: Buffer, data: Buffer, context: string): Buffer {
	const nonce = crypto.randomBytes(NONCE_LENGTH);
	const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(context));
	return Buffer.concat([Buffer.from([VERSION]), nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

function open (key: Buffer, sealed: Buffer, context: string): Buffer {
	if (sealed.length < 1 + NONCE_LENGTH + TAG_LENGTH || sealed[0] !== VERSION) throw new Error("Unknown format");
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, sealed.subarray(1, 1 + NONCE_LENGTH), { authTagLength: TAG_LENGTH });
	decipher.setAAD(Buffer.from(context));
	decipher.setAuthTag(sealed.subarray(-TAG_LENGTH));
	return Buffer.concat([decipher.update(sealed.subarray(1 + NONCE_LENGTH, -TAG_LENGTH)), decipher.final()]);
}

export class Documents {
	readonly #log: FastifyBaseLogger;
	readonly #dir: string;
	readonly #removed: string;
	readonly #masterKey: Buffer;
	#enabled = false;

	/** dir empty: documents off */
	constructor (log: FastifyBaseLogger, dir: string, masterKey: string) {
		this.#log = log;
		this.#dir = dir;
		this.#removed = path.join(dir, "removed");
		this.#masterKey = Buffer.from(crypto.hkdfSync("sha256", masterKey, "", KEY_CONTEXT, 32));
	}

	/** The folder is configured and can be written */
	get enabled (): boolean {
		return this.#enabled;
	}

	/** At startup: a folder that can't be used turns the documents off, never stops the server */
	async start (): Promise<void> {
		if (!this.#dir) return;
		try {
			await fs.mkdir(this.#removed, { recursive: true });
			// Written, not only asked: a read-only mount tells it here
			const probe = path.join(this.#dir, `.probe-${process.pid}`);
			await fs.writeFile(probe, "");
			await fs.rm(probe);
			this.#enabled = true;
		} catch (error) {
			this.#log.error({ code: (error as NodeJS.ErrnoException).code }, "Documents off: the folder DOCUMENTS_DIR can't be written by the backend");
		}
	}

	/** Encrypts and writes a file: its name and its wrapped key, to save with the document */
	async write (data: Buffer): Promise<{ file: string; wrappedKey: Buffer }> {
		const file = crypto.randomUUID();
		const key = crypto.randomBytes(32);
		const target = path.join(this.#dir, file);
		const temporary = `${target}.tmp`;
		try {
			// On the disk before its row, whole or not at all
			const handle = await fs.open(temporary, "wx", 0o600);
			try {
				await handle.writeFile(seal(key, data, file));
				await handle.sync();
			} finally {
				await handle.close();
			}
			await fs.rename(temporary, target);
		} catch (error) {
			await fs.rm(temporary, { force: true });
			throw error;
		}
		return { file, wrappedKey: seal(this.#masterKey, key, file) };
	}

	/** Content of a file; null: missing or altered (logged) */
	async read (file: string, wrappedKey: Buffer): Promise<Buffer | null> {
		try {
			const sealed = await fs.readFile(path.join(this.#dir, file)).catch(async (error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				// The database was restored after the document had been removed
				return fs.readFile(path.join(this.#removed, file));
			});
			return open(open(this.#masterKey, wrappedKey, file), sealed, file);
		} catch (error) {
			this.#log.error({ err: error, file }, "Document not readable");
			return null;
		}
	}

	/** A file whose document wasn't saved */
	async discard (file: string): Promise<void> {
		await fs.rm(path.join(this.#dir, file), { force: true });
	}

	/** Job: files without a document set aside, deleted after REMOVED_DAYS; back in place when the document is there again */
	async tidy (sql: Sql, now = Date.now()): Promise<void> {
		if (!this.#enabled) return;
		// The folder first: a document saved meanwhile is in the rows read after it
		const present = await fs.readdir(this.#dir);
		const removed = await fs.readdir(this.#removed);
		const known = new Set((await sql<{ file: string }[]>`SELECT file FROM documents`).map(row => row.file));
		for (const name of present) {
			const partial = name.endsWith(".tmp");
			if (!FILE_NAME.test(partial ? name.slice(0, -4) : name) || known.has(name)) continue;
			const from = path.join(this.#dir, name);
			if (now - (await fs.stat(from)).mtimeMs < SETTLING_MS) continue;
			if (partial) {
				await fs.rm(from, { force: true });
				continue;
			}
			// The days count from here
			await fs.utimes(from, new Date(now), new Date(now));
			await fs.rename(from, path.join(this.#removed, name));
		}
		for (const name of removed) {
			if (!FILE_NAME.test(name)) continue;
			const from = path.join(this.#removed, name);
			if (known.has(name)) await fs.rename(from, path.join(this.#dir, name));
			else if (now - (await fs.stat(from)).mtimeMs > REMOVED_DAYS * 86400e3) await fs.rm(from, { force: true });
		}
	}
}
