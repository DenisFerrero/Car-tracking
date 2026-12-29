import { DIRECTION_DOWNLINK, DeviceSecrets } from "../../backend/src/crypto/device.ts";
import { RESULT, STATUS, TYPE, decodeAck, decodeCommand, decryptFrame, encodeCommandResult, encodeHello, encodeTelemetry, parseFrame } from "../../backend/src/protocol/protocol.ts";
import type { Command, Point } from "../../backend/src/protocol/protocol.ts";

// A tracker as the firmware: WebSocket on /tracker of the backend, the binary protocol
// encrypted with the key of its IMEI (from CRYPTO_MASTER_KEY, the same of the backend), HELLO
// and its ACK, then telemetry frames. Its pairing code is the one on the label.

const secrets = new DeviceSecrets(process.env.CRYPTO_MASTER_KEY ?? "");

export { COMMAND, EVENT, FEATURE, STATUS } from "../../backend/src/protocol/protocol.ts";

/** A point of a drive: the values of a car moving, the position and the rest as given */
export function point (time: Date, lat: number, lon: number, fields: Partial<Point> = {}): Point {
	return {
		time, lat, lon, altitude: 120, pressure: 1013.2, temperature: 21.5, speed: 50, satellites: 9, signal: -71, voltage: 12.6,
		events: 0, cell: null, stale: false, status: STATUS.MOVING, ...fields
	};
}

export class Tracker {
	readonly imei: string;
	readonly #key: Buffer;
	#socket: WebSocket | null = null;
	#counter = Math.floor(Date.now() / 1000);
	deviceId = 0;
	/** Commands received, each answered with OK */
	readonly commands: Command[] = [];

	constructor (imei: string) {
		this.imei = imei;
		this.#key = secrets.deviceKey(imei);
	}

	/** Pairing code of the label */
	get code (): string {
		return secrets.pairingCode(this.imei);
	}

	/** Connected and authenticated: HELLO, then the ACK with the id of the device */
	async connect (features = 0): Promise<number> {
		const socket = new WebSocket(`${process.env.BASE_URL!.replace(/^http/, "ws")}/tracker`);
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		await new Promise((resolve, reject) => {
			socket.addEventListener("open", resolve, { once: true });
			socket.addEventListener("error", () => reject(new Error("Tracker connection failed")), { once: true });
		});
		socket.addEventListener("message", event => {
			const frame = parseFrame(Buffer.from(event.data as ArrayBuffer));
			const plaintext = frame.type === TYPE.COMMAND ? decryptFrame(frame, this.#key, DIRECTION_DOWNLINK) : null;
			if (!plaintext) return;
			this.commands.push(...decodeCommand(plaintext));
			socket.send(new Uint8Array(encodeCommandResult(this.#key, this.deviceId, this.#counter++, Math.floor(Date.now() / 1000), frame.counter, RESULT.OK)));
		});
		const ack = new Promise<number>((resolve, reject) => {
			socket.addEventListener("message", event => {
				const frame = parseFrame(Buffer.from(event.data as ArrayBuffer));
				const plaintext = decryptFrame(frame, this.#key, DIRECTION_DOWNLINK);
				if (frame.type === TYPE.ACK && plaintext) resolve(decodeAck(plaintext).deviceId);
			});
			socket.addEventListener("close", () => reject(new Error("Tracker closed before its ACK")), { once: true });
		});
		socket.send(new Uint8Array(encodeHello(this.#key, this.imei, this.#counter++, Math.floor(Date.now() / 1000), {
			manufacturer: "Quectel", model: "EG915U", revision: "e2e", firmware: "e2e-1.0", features
		})));
		this.deviceId = await ack;
		return this.deviceId;
	}

	/** Points in frames of 6, as the firmware */
	send (points: Point[]): void {
		for (let i = 0; i < points.length; i += 6) {
			this.#socket!.send(new Uint8Array(encodeTelemetry(this.#key, this.deviceId, this.#counter++, points.slice(i, i + 6))));
		}
	}

	close (): void {
		this.#socket?.close(1000);
		this.#socket = null;
	}
}
