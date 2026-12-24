import assert from "node:assert/strict";
import pino from "pino";
import { WebSocket } from "ws";
import type { FastifyBaseLogger } from "fastify";
import { loadConfig } from "../config.ts";
import { connect } from "../db.ts";
import { hashToken, pkceChallenge, randomToken } from "../auth/secrets.ts";
import { resetSchema } from "./reset.ts";
import { DIRECTION_DOWNLINK, RESULT, STATUS, TYPE, decodeAck, decodeCommand, decodeFirmwareOffer, decodeTelemetryAck, decryptFrame,
	encodeCommandResult, encodeHello, encodeTelemetry, parseFrame } from "../protocol/protocol.ts";
import type { Command, FirmwareOffer, Point } from "../protocol/protocol.ts";
import { startServer } from "../server.ts";
import type { Server } from "../server.ts";
import type { GatewayOptions } from "../tracker/gateway.ts";
import type { FakeOidcProvider, FakeUser } from "./oidc-provider.ts";

// Shared helpers of the end to end tests: a backend on a clean TimescaleDB, with the account of
// the backend as in production (owner of the database, not a superuser), e.g.
//   docker run -d --rm --name ct-test-db -p 55432:5432 -e POSTGRES_PASSWORD=test timescale/timescaledb:2.32.2-pg17 //     postgres -c shared_preload_libraries=timescaledb,pg_stat_statements
//   docker exec -i ct-test-db psql -h 127.0.0.1 -U postgres -v owner=car_tracking -v password=test -v database=ct_test -f - < scripts/owner-database.sql
//   TEST_DATABASE_URL=postgres://car_tracking:test@localhost:55432/ct_test npm test
// Every test file empties the database at the start (the files run one at a time).

export const DATABASE_URL = process.env.TEST_DATABASE_URL;
export const SKIP = !DATABASE_URL && "TEST_DATABASE_URL not set";
export const MASTER_KEY = "integration-test-master-key-0123456789";
export const PUBLIC_URL = "http://localhost:4999";
export const OIDC_SECRET = "fake-oidc-client-secret-0123456789abcdef";

export interface Response {
	status: number;
	body: any;
	headers: Headers;
}

export interface ApiOptions {
	token?: string;
	body?: unknown;
	headers?: Record<string, string>;
}

export interface User {
	id: number;
	token: string;
}

/** Result of a login through the provider: where the backend sent the browser */
export interface LoginResult {
	location: URL;
	code: string | null;
	error: string | null;
	verifier: string;
}

export async function resetDatabase (): Promise<void> {
	const sql = connect(DATABASE_URL!);
	await resetSchema(sql);
	await sql.end();
}

export class Harness {
	server!: Server;
	base!: string;

	static async start (env: Record<string, string> = {}, reset = true, trackerOptions: Partial<GatewayOptions> = {}): Promise<Harness> {
		const harness = new Harness();
		if (reset) await resetDatabase();
		const config = loadConfig({
			DATABASE_URL,
			CRYPTO_MASTER_KEY: MASTER_KEY,
			PUBLIC_URL,
			HOST: "127.0.0.1",
			PORT: "0",
			NODE_ENV: "test",
			LOG_LEVEL: "silent",
			RATE_LIMIT: "100000",
			AUTH_RATE_LIMIT: "100000",
			// No public data from the internet in the tests
			FUEL_PRICES_URL: "",
			FUEL_STATIONS_URL: "",
			GEOCODING_URL: "",
			// No provider unless the test starts one (the client contacts it only at the login)
			OIDC_ISSUER: "http://127.0.0.1:9",
			OIDC_CLIENT_SECRET: OIDC_SECRET,
			...env
		});
		harness.server = await startServer(config, pino({ level: process.env.TEST_LOG_LEVEL ?? "silent" }) as FastifyBaseLogger, trackerOptions);
		harness.base = harness.server.address.replace("[::1]", "localhost");
		return harness;
	}

	get sql () {
		return this.server.ctx.sql;
	}

	async close (): Promise<void> {
		await this.server?.close();
	}

	async api (method: string, path: string, options: ApiOptions = {}): Promise<Response> {
		const response = await fetch(this.base + path, {
			method,
			headers: {
				...(options.body !== undefined ? { "content-type": "application/json" } : {}),
				...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
				...options.headers
			},
			body: options.body !== undefined ? JSON.stringify(options.body) : undefined
		});
		const text = await response.text();
		let body: unknown = text;
		try {
			body = text ? JSON.parse(text) : null;
		} catch {
			// Not JSON (web app files)
		}
		return { status: response.status, body, headers: response.headers };
	}

	/** Account as after a login at the provider, with a full app session */
	async onboard (email: string, name: string, isAdmin = false): Promise<User> {
		const [row] = await this.sql<{ id: number }[]>`
			INSERT INTO users (email, name, is_admin, oidc_subject, identity_checked_at)
			VALUES (${email}, ${name}, ${isAdmin}, ${`sub-${email}`}, now()) RETURNING id`;
		await this.sql`INSERT INTO auth_events (user_id, event) VALUES (${row!.id}, 'login')`;
		return { id: row!.id, token: await this.session(row!.id) };
	}

	/**
	 * Login through the provider, the browser played by the test: start -> provider ->
	 * callback. deny: the provider refuses the user (access_denied).
	 */
	async oidcLogin (provider: FakeOidcProvider, user: FakeUser | "deny", options: { target?: "web" | "app"; returnPath?: string; fresh?: boolean } = {}): Promise<LoginResult> {
		const verifier = randomToken(48);
		const query = new URLSearchParams({ target: options.target ?? "app", challenge: pkceChallenge(verifier), ...(options.returnPath ? { return: options.returnPath } : {}),
			...(options.fresh ? { fresh: "1" } : {}) });
		const start = await fetch(`${this.base}/api/auth/oidc/start?${query}`, { redirect: "manual" });
		assert.equal(start.status, 303, await start.text());
		const authorize = start.headers.get("location")!;
		const callback = user === "deny" ? provider.deny(authorize) : provider.authorize(authorize, user);
		const back = await fetch(callback.replace(PUBLIC_URL, this.base), { redirect: "manual" });
		assert.equal(back.status, 303, await back.text());
		const location = new URL(back.headers.get("location")!);
		return { location, code: location.searchParams.get("login_code"), error: location.searchParams.get("login_error"), verifier };
	}

	/** Login through the provider and exchange of the code: session token of the app */
	async oidcSession (provider: FakeOidcProvider, user: FakeUser): Promise<string> {
		const login = await this.oidcLogin(provider, user);
		assert.ok(login.code, login.location.toString());
		const exchange = await this.api("POST", "/api/auth/oidc/exchange", { body: { code: login.code, verifier: login.verifier, client: "app" } });
		assert.equal(exchange.status, 200, JSON.stringify(exchange.body));
		return exchange.body.token;
	}

	/** Extra full session of a user */
	async session (userId: number, client: "app" | "web" = "app", authenticatedAgoMs = 0): Promise<string> {
		const token = randomToken();
		await this.sql`
			INSERT INTO sessions (token_hash, user_id, client, expires_at, authenticated_at)
			VALUES (${hashToken(token)}, ${userId}, ${client}, now() + interval '1 hour', ${new Date(Date.now() - authenticatedAgoMs)})`;
		return token;
	}

	/** Device owned by a user, claimed with its pairing code. Installed long ago, unless `now`: the tests send points of the past */
	async claim (user: User, imei: string, name = "Panda", now = false): Promise<number> {
		const code = this.server.ctx.secrets.pairingCode(imei);
		const claim = await this.api("POST", "/api/devices/claim", { token: user.token, body: { imei, code, name, color: "#FF5722" } });
		assert.equal(claim.status, 200, JSON.stringify(claim.body));
		if (!now) await this.sql`UPDATE tracker_installations SET installed_at = now() - interval '2 years' WHERE vehicle_id = ${claim.body.id} AND removed_at IS NULL`;
		return claim.body.id;
	}

	/** The shares of a device made hours ago: viewers see nothing from before the share, the tests send points of the past */
	async sharedSince (deviceId: number, hours = 20): Promise<void> {
		await this.sql`UPDATE device_users SET created_at = now() - ${`${hours} hours`}::interval WHERE device_id = ${deviceId} AND role = 'viewer'`;
	}

	/** a asks b with the friend code of b, b accepts */
	async befriend (a: User, b: User): Promise<void> {
		const code = (await this.api("GET", "/api/friends", { token: b.token })).body.code;
		const asked = await this.api("POST", "/api/friends", { token: a.token, body: { code } });
		assert.equal(asked.status, 200, JSON.stringify(asked.body));
		const accepted = await this.api("POST", `/api/friends/requests/${a.id}/accept`, { token: b.token });
		assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
	}

	/** Realtime channel of the app with the received messages */
	async live (token: string): Promise<Live> {
		const socket = new WebSocket(this.base.replace("http", "ws") + "/api/live", { headers: { authorization: `Bearer ${token}` } });
		const live = new Live(socket);
		await new Promise((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		await waitFor(() => live.messages.some(message => message.type === "hello"));
		return live;
	}
}

export class Live {
	readonly socket: WebSocket;
	readonly messages: { type: string; [key: string]: any }[] = [];
	closed: { code: number; reason: string } | null = null;

	constructor (socket: WebSocket) {
		this.socket = socket;
		socket.on("message", data => this.messages.push(JSON.parse(data.toString())));
		socket.on("close", (code, reason) => { this.closed = { code, reason: reason.toString() }; });
	}

	send (message: unknown): void {
		this.socket.send(typeof message === "string" ? message : JSON.stringify(message));
	}

	of (type: string) {
		return this.messages.filter(message => message.type === type);
	}

	close (): void {
		this.socket.close();
	}
}

export async function waitFor (condition: () => boolean | Promise<boolean>, timeout = 5000): Promise<void> {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		if (await condition()) return;
		await sleep(20);
	}
	throw new Error("Timeout waiting for condition");
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// --- Tracker simulated with the protocol of the firmware

export function point (time: Date, lat: number, lon: number, extra: Partial<Point> = {}): Point {
	return {
		time, lat, lon, altitude: 120, pressure: 1013, temperature: 21.5, speed: 40, satellites: 9, signal: -80,
		voltage: 12.6, events: 0, cell: null, stale: false, status: STATUS.MOVING, ...extra
	};
}

/** Tracker on the WebSocket of the gateway, frames encoded like the firmware */
export class Tracker {
	readonly socket: WebSocket;
	readonly key: Buffer;
	readonly imei: string;
	readonly received: Buffer[] = [];
	counter = Math.floor(Date.now() / 1000);
	deviceId = 0;
	closed: number | null = null;

	private constructor (socket: WebSocket, key: Buffer, imei: string) {
		this.socket = socket;
		this.key = key;
		this.imei = imei;
		socket.on("message", (data: Buffer) => this.received.push(data));
		socket.on("close", code => { this.closed = code; });
	}

	static url (h: Harness): string {
		return h.base.replace("http", "ws") + "/tracker";
	}

	/** WebSocket open, nothing sent yet: hello() authenticates it */
	static async connect (h: Harness, imei: string, key = h.server.ctx.secrets.deviceKey(imei)): Promise<Tracker> {
		const socket = new WebSocket(Tracker.url(h));
		socket.binaryType = "nodebuffer";
		const tracker = new Tracker(socket, key, imei);
		await new Promise<void>((resolve, reject) => {
			socket.once("open", () => resolve());
			socket.once("error", reject);
		});
		return tracker;
	}

	#frames (type: number): Buffer[] {
		return this.received.filter(data => (data[0]! & 0x0F) === type);
	}

	/** Sends a HELLO, returns its counter */
	sendHello (firmware = "3.0.0", features?: number): number {
		const counter = this.counter++;
		this.raw(encodeHello(this.key, this.imei, counter, Math.floor(Date.now() / 1000), {
			manufacturer: "SIMCOM", model: "A7670E", revision: "1", firmware, features
		}));
		return counter;
	}

	/** HELLO -> ACK with the device id, answering this HELLO */
	async hello (firmware = "3.0.0", features?: number): Promise<number> {
		const before = this.#frames(TYPE.ACK).length;
		const counter = this.sendHello(firmware, features);
		await waitFor(() => this.#frames(TYPE.ACK).length > before);
		const ack = decodeAck(decryptFrame(parseFrame(this.#frames(TYPE.ACK).at(-1)!), this.key, DIRECTION_DOWNLINK)!);
		assert.equal(ack.hello, counter);
		this.deviceId = ack.deviceId;
		return this.deviceId;
	}

	raw (data: Buffer | string): void {
		this.socket.send(data);
	}

	/** Sends a TELEMETRY frame, returns its counter */
	send (points: Point[], deviceId = this.deviceId): number {
		const counter = this.counter++;
		this.raw(encodeTelemetry(this.key, deviceId, counter, points));
		return counter;
	}

	/** TELEMETRY_ACK frames received: counter of the last TELEMETRY frame saved and server time */
	acks (): { telemetry: number; timestamp: number }[] {
		return this.#frames(TYPE.TELEMETRY_ACK).map(data => {
			const frame = parseFrame(data);
			return { telemetry: decodeTelemetryAck(decryptFrame(frame, this.key, DIRECTION_DOWNLINK)!), timestamp: frame.timestamp };
		});
	}

	/** Highest TELEMETRY counter confirmed, -1 for none */
	confirmed (): number {
		return Math.max(-1, ...this.acks().map(ack => ack.telemetry));
	}

	commands (): { counter: number; commands: Command[] }[] {
		return this.#frames(TYPE.COMMAND).map(data => {
			const frame = parseFrame(data);
			return { counter: frame.counter, commands: decodeCommand(decryptFrame(frame, this.key, DIRECTION_DOWNLINK)!) };
		});
	}

	offers (): FirmwareOffer[] {
		return this.#frames(TYPE.FW_OFFER).map(data => decodeFirmwareOffer(decryptFrame(parseFrame(data), this.key, DIRECTION_DOWNLINK)!));
	}

	signedOffers (): FirmwareOffer[] {
		return this.#frames(TYPE.FW_OFFER_SIGNED).map(data => decodeFirmwareOffer(decryptFrame(parseFrame(data), this.key, DIRECTION_DOWNLINK)!, true));
	}

	/** FW_CHUNK frames: offset and data */
	chunks (): { offset: number; data: Buffer }[] {
		return this.#frames(TYPE.FW_CHUNK).map(data => ({ offset: data.readUInt32LE(1), data: data.subarray(5) }));
	}

	result (commandCounter: number, result: number = RESULT.OK): void {
		this.raw(encodeCommandResult(this.key, this.deviceId, this.counter++, Math.floor(Date.now() / 1000), commandCounter, result));
	}

	async close (): Promise<void> {
		if (this.closed !== null) return;
		const done = new Promise(resolve => this.socket.once("close", resolve));
		this.socket.close();
		await done;
	}
}
