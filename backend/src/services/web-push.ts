import crypto from "node:crypto";
import type { PushResult } from "./fcm.ts";

// Web Push (RFC 8030) for the browsers, without libraries: the content is encrypted for the
// browser (RFC 8291, aes128gcm) and the push service of the browser (Google for Chrome and
// Edge, Mozilla for Firefox...) sees only ciphertext. The server signs its requests with a
// VAPID key (RFC 8292) derived from CRYPTO_MASTER_KEY: nothing to configure or store.

const VAPID_CONTEXT = "car-tracking/web-push/v1";
// Order of the P-256 group: a private key must be below it
const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
const RECORD_SIZE = 4096;

/** Push services of the browsers: the server sends only to these (no requests to internal hosts) */
export const PUSH_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "push.apple.com", "notify.windows.com"];

export function allowedEndpoint (endpoint: string, hosts: readonly string[], allowHttp: boolean): boolean {
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) return false;
	return hosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

export interface Subscription {
	endpoint: string;
	/** Public key of the browser, P-256 uncompressed (65 bytes) */
	p256dh: Buffer;
	/** Authentication secret of the browser (16 bytes) */
	auth: Buffer;
}

/** Body of a Web Push message: header (salt, record size, key of the server) and one record */
export function encrypt (payload: Buffer, subscription: Pick<Subscription, "p256dh" | "auth">): Buffer {
	const server = crypto.createECDH("prime256v1");
	const serverPublic = server.generateKeys();
	const shared = server.computeSecret(subscription.p256dh);
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), subscription.p256dh, serverPublic]);
	const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, subscription.auth, keyInfo, 32));
	const salt = crypto.randomBytes(16);
	const key = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
	const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));

	const cipher = crypto.createCipheriv("aes-128-gcm", key, nonce);
	// 0x02: last (and only) record, no padding
	const record = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(RECORD_SIZE, 16);
	header.writeUInt8(serverPublic.length, 20);
	return Buffer.concat([header, serverPublic, record]);
}

export class WebPush {
	readonly #key: crypto.KeyObject;
	readonly #publicKey: Buffer;
	readonly #subject: string;

	constructor (masterKey: string, subject: string) {
		let d = crypto.createHmac("sha256", masterKey).update(VAPID_CONTEXT).digest();
		// Out of range once in 2^32: the next hash
		while (BigInt(`0x${d.toString("hex")}`) >= P256_ORDER || d.every(byte => byte === 0)) d = crypto.createHash("sha256").update(d).digest();
		const ecdh = crypto.createECDH("prime256v1");
		ecdh.setPrivateKey(d);
		this.#publicKey = ecdh.getPublicKey();
		this.#key = crypto.createPrivateKey({
			key: {
				kty: "EC", crv: "P-256", d: d.toString("base64url"),
				x: this.#publicKey.subarray(1, 33).toString("base64url"), y: this.#publicKey.subarray(33).toString("base64url")
			},
			format: "jwk"
		});
		this.#subject = subject;
	}

	/** Application server key for PushManager.subscribe (base64url) */
	get publicKey (): string {
		return this.#publicKey.toString("base64url");
	}

	#authorization (endpoint: string): string {
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
			aud: new URL(endpoint).origin,
			exp: Math.floor(Date.now() / 1000) + 12 * 3600,
			sub: this.#subject
		})}`;
		const signature = crypto.sign("sha256", Buffer.from(unsigned), { key: this.#key, dsaEncoding: "ieee-p1363" }).toString("base64url");
		return `vapid t=${unsigned}.${signature}, k=${this.publicKey}`;
	}

	async send (subscription: Subscription, payload: Buffer, urgent: boolean): Promise<PushResult> {
		const response = await fetch(subscription.endpoint, {
			method: "POST",
			headers: {
				authorization: this.#authorization(subscription.endpoint),
				"content-encoding": "aes128gcm",
				"content-type": "application/octet-stream",
				ttl: "86400",
				urgency: urgent ? "high" : "normal"
			},
			// Only the push services allowed at the subscription, never where they would send
			redirect: "error",
			body: encrypt(payload, subscription),
			signal: AbortSignal.timeout(10e3)
		});
		if (response.ok) return "ok";
		// Subscription expired or cancelled by the user
		if (response.status === 404 || response.status === 410) return "invalid";
		return "error";
	}
}
