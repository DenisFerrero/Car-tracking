import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { Sql } from "../db.ts";
import type { Auth, AuthUser, SessionListener } from "../http/session.ts";
import { canSee, deviceAccess, isActive, visibleDevices } from "./access.ts";
import type { Access } from "./access.ts";
import type { Commands } from "./commands.ts";

// Realtime channel of the app (WebSocket /api/live, JSON messages). Every connection
// receives the events of the devices its user can see: everything for the owner, the
// position only for the viewers. The map of a device opened by its owner ("watch") asks
// the tracker for the live tracking while the map stays open; viewers get the normal
// updates and don't spend the data plan of the owner.
//
// Client -> server: { type: "watch" | "unwatch", deviceId } | { type: "ping" }
// Server -> client: { type: "hello" | "pong" | "position" | "device" | "command" | "notification" | "registered" | "access" | "friends", ... }
//
// A connection lives as long as its session: closed (4001) when the session ends (logout,
// closed from the account, other sessions closed, blocked user) and, at every ping, when it
// expired or the last login at the provider is older than OIDC_REAUTH_DAYS. After a login that
// confirms an action a new session replaces the one of the device: closed with 4000, the app is
// still logged in and connects again with the new one.

const PING_INTERVAL = 30e3;
const LIVE_RENEW_INTERVAL = 4 * 60e3;
// Per connection: burst of 20 messages, then 2 per second
const MESSAGE_BURST = 20;
const MESSAGE_RATE = 2;
export const MAX_CONNECTIONS_PER_USER = 10;
const MAX_MESSAGE_LENGTH = 200;

const clientMessage = z.discriminatedUnion("type", [
	z.strictObject({ type: z.enum(["watch", "unwatch"]), deviceId: z.number().int().positive().max(2 ** 31 - 1) }),
	z.strictObject({ type: z.literal("ping") })
]);

interface Connection {
	socket: WebSocket;
	user: AuthUser;
	/** Hash of the token of the session that opened it */
	session: Buffer;
	devices: Map<number, Access>;
	watching: Set<number>;
	alive: boolean;
	tokens: number;
	refilledAt: number;
	/** Counts the changes of its devices: what was read before one is old */
	changes: number;
}

/** The sessions still valid among the given ones (hex of the hash): http/session.ts validSessions */
export type SessionCheck = (tokenHashes: Buffer[]) => Promise<Set<string>>;

export class Hub implements SessionListener {
	readonly #sql: Sql;
	readonly #log: FastifyBaseLogger;
	readonly #commands: Commands;
	readonly #checkSessions: SessionCheck | null;
	readonly #connections = new Set<Connection>();
	readonly #timers: NodeJS.Timeout[] = [];

	constructor (sql: Sql, log: FastifyBaseLogger, commands: Commands, checkSessions: SessionCheck | null = null) {
		this.#sql = sql;
		this.#log = log;
		this.#commands = commands;
		this.#checkSessions = checkSessions;

		this.#timers.push(setInterval(() => {
			this.#ping();
			void this.checkSessions().catch(error => this.#log.warn({ err: error }, "Check of the realtime sessions failed"));
		}, PING_INTERVAL));
		this.#timers.push(setInterval(() => void this.renewLive(), LIVE_RENEW_INTERVAL));
		// Commands and their results are for the owner only
		commands.onChange((deviceId, command) => this.toDevice(deviceId, { type: "command", deviceId, command }));
	}

	get connections (): number {
		return this.#connections.size;
	}

	async attach (socket: WebSocket, auth: Pick<Auth, "user" | "tokenHash">): Promise<void> {
		const { user } = auth;
		const own = [...this.#connections].filter(connection => connection.user.id === user.id);
		if (own.length >= MAX_CONNECTIONS_PER_USER) {
			socket.close(4009, "too many connections");
			return;
		}
		// Counted at once: connections opened together can't pass the limit while the devices load
		const connection: Connection = {
			socket, user, session: auth.tokenHash, devices: new Map(), watching: new Set(), alive: true,
			tokens: MESSAGE_BURST, refilledAt: Date.now(), changes: 0
		};
		this.#connections.add(connection);
		socket.on("close", () => this.#connections.delete(connection));
		try {
			// A share revoked while they are read must not come back with the old answer
			for (let before = -1; before !== connection.changes;) {
				before = connection.changes;
				connection.devices = await visibleDevices(this.#sql, user.id);
			}
		} catch (error) {
			this.#connections.delete(connection);
			throw error;
		}

		socket.on("pong", () => { connection.alive = true; });
		socket.on("message", (data, binary) => {
			if (!this.#allow(connection)) {
				socket.close(4008, "rate limit");
				return;
			}
			if (binary) return;
			void this.#onMessage(connection, data.toString()).catch(error => this.#log.warn({ err: error }, "Realtime message failed"));
		});
		this.#send(connection, { type: "hello", user: user.id });
	}

	/** Token bucket of the messages of a connection */
	#allow (connection: Connection): boolean {
		const now = Date.now();
		connection.tokens = Math.min(MESSAGE_BURST, connection.tokens + (now - connection.refilledAt) / 1000 * MESSAGE_RATE);
		connection.refilledAt = now;
		if (connection.tokens < 1) return false;
		connection.tokens -= 1;
		return true;
	}

	async #onMessage (connection: Connection, text: string): Promise<void> {
		if (text.length > MAX_MESSAGE_LENGTH) return;
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			return;
		}
		const parsed = clientMessage.safeParse(json);
		if (!parsed.success) return;
		const message = parsed.data;

		if (message.type === "ping") {
			this.#send(connection, { type: "pong" });
		} else if (message.type === "watch") {
			let access: Access | null = null;
			for (let before = -1; before !== connection.changes;) {
				before = connection.changes;
				access = await deviceAccess(this.#sql, connection.user.id, message.deviceId);
			}
			if (!access) return;
			connection.devices.set(message.deviceId, access);
			connection.watching.add(message.deviceId);
			if (access.role === "owner" && access.kind === "tracker") await this.#commands.ensureLive(message.deviceId);
		} else {
			connection.watching.delete(message.deviceId);
		}
	}

	#send (connection: Connection, message: unknown): void {
		if (connection.socket.readyState === connection.socket.OPEN) connection.socket.send(JSON.stringify(message));
	}

	#ping (): void {
		for (const connection of this.#connections) {
			if (!connection.alive) {
				connection.socket.terminate();
				this.#connections.delete(connection);
				continue;
			}
			connection.alive = false;
			connection.socket.ping();
		}
	}

	/** Renews the live tracking of the devices watched by their owners */
	async renewLive (): Promise<void> {
		const watched = new Set<number>();
		for (const connection of this.#connections) {
			for (const id of connection.watching) {
				const access = connection.devices.get(id);
				if (access?.role === "owner" && access.kind === "tracker") watched.add(id);
			}
		}
		for (const id of watched) {
			await this.#commands.ensureLive(id).catch(error => this.#log.warn({ err: error, deviceId: id }, "Live renewal failed"));
		}
	}

	/**
	 * Event of a device: `message` for the owner, `viewerMessage` for the viewers (nothing
	 * when undefined). An expired share is dropped here, at the first event after the end.
	 * at: time of what the event tells, not sent to the viewers who can't see that time.
	 */
	toDevice (deviceId: number, message: unknown, viewerMessage?: unknown, at?: Date): void {
		const now = Date.now();
		for (const connection of this.#connections) {
			const access = connection.devices.get(deviceId);
			if (!access) continue;
			if (!isActive(access, now)) {
				connection.devices.delete(deviceId);
				connection.watching.delete(deviceId);
				this.#send(connection, { type: "access", deviceId, revoked: true });
				continue;
			}
			if (access.role === "owner") this.#send(connection, message);
			else if (viewerMessage !== undefined && (at === undefined || canSee(access, at, now))) this.#send(connection, viewerMessage);
		}
	}

	toUser (userId: number, message: unknown): void {
		for (const connection of this.#connections) if (connection.user.id === userId) this.#send(connection, message);
	}

	/** Vehicles whose tracker was installed, moved or removed: their users reload them */
	async devicesChanged (ids: number[]): Promise<void> {
		const users = await this.#sql<{ user_id: number }[]>`SELECT DISTINCT user_id FROM device_users WHERE device_id = ANY (${ids})`;
		for (const { user_id: userId } of users) {
			await this.refreshUser(userId);
			for (const connection of this.#connections) {
				if (connection.user.id !== userId) continue;
				for (const id of ids) if (connection.devices.has(id)) this.#send(connection, { type: "access", deviceId: id, revoked: false });
			}
		}
	}

	/** After a change of the devices of a user (claim, share, revocation, expiry) */
	async refreshUser (userId: number): Promise<void> {
		const own = [...this.#connections].filter(connection => connection.user.id === userId);
		if (own.length === 0) return;
		const reading = new Map(own.map(connection => [connection, ++connection.changes]));
		const devices = await visibleDevices(this.#sql, userId);
		for (const connection of own) {
			// Another change meanwhile: its own reading is newer
			if (connection.changes !== reading.get(connection)) continue;
			for (const id of connection.devices.keys()) {
				if (!devices.has(id)) {
					connection.watching.delete(id);
					this.#send(connection, { type: "access", deviceId: id, revoked: true });
				}
			}
			for (const id of devices.keys()) {
				if (!connection.devices.has(id)) this.#send(connection, { type: "access", deviceId: id, revoked: false });
			}
			connection.devices = new Map(devices);
		}
	}

	/** Closes the connections of a user (logout everywhere, disabled account) */
	disconnectUser (userId: number): void {
		for (const connection of this.#connections) if (connection.user.id === userId) this.#end(connection);
	}

	/** Sessions ended (logout, closed from the account or by the administrator): their connections */
	sessionsEnded (tokenHashes: Buffer[]): void {
		for (const connection of this.#connections) {
			if (tokenHashes.some(hash => hash.equals(connection.session))) this.#end(connection);
		}
	}

	/** A new session took the place of this one on the same device: to connect again, not logged out */
	sessionReplaced (tokenHash: Buffer): void {
		for (const connection of this.#connections) if (tokenHash.equals(connection.session)) this.#end(connection, 4000, "session replaced");
	}

	/**
	 * Closes the connections whose session is no longer valid: expired, account blocked, last
	 * login at the provider older than OIDC_REAUTH_DAYS (user out of the group in lldap)
	 */
	async checkSessions (): Promise<void> {
		if (!this.#checkSessions || this.#connections.size === 0) return;
		// The connections of now: one opened during the query has just been checked
		const checked = [...this.#connections];
		const sessions = new Map(checked.map(connection => [connection.session.toString("hex"), connection.session]));
		const valid = await this.#checkSessions([...sessions.values()]);
		for (const connection of checked) {
			if (this.#connections.has(connection) && !valid.has(connection.session.toString("hex"))) this.#end(connection);
		}
	}

	#end (connection: Connection, code = 4001, reason = "session ended"): void {
		this.#connections.delete(connection);
		connection.socket.close(code, reason);
	}

	close (): void {
		for (const timer of this.#timers) clearInterval(timer);
		for (const connection of this.#connections) connection.socket.close(1001, "server shutdown");
	}
}
