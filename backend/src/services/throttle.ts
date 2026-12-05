import net from "node:net";

// In memory counters per key (client address) with a temporary ban: cheap protection that
// runs before any database query or password check.

/**
 * Key of a client address for the limits: an IPv4 address as it is (also mapped in IPv6), an
 * IPv6 address by its /64, the block one subscriber gets (a single host can use all of it)
 */
export function addressKey (ip: string): string {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
	if (mapped) return mapped[1]!;
	const address = ip.split("%")[0]!;
	if (!net.isIPv6(address)) return ip;
	const [head = "", tail] = address.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	// An IPv4 address at the end takes two groups
	const groups = right.at(-1)?.includes(".") ? right.length + 1 : right.length;
	const all = [...left, ...Array<string>(Math.max(0, 8 - left.length - groups)).fill("0"), ...right];
	return `${all.slice(0, 4).map(group => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
}

interface Entry {
	count: number;
	windowStart: number;
	bannedUntil: number;
}

export class Throttle {
	readonly #limit: number;
	readonly #windowMs: number;
	readonly #banMs: number;
	readonly #entries = new Map<string, Entry>();

	/** More than `limit` hits within `windowMs` ban the key for `banMs` */
	constructor (limit: number, windowMs: number, banMs: number) {
		this.#limit = limit;
		this.#windowMs = windowMs;
		this.#banMs = banMs;
	}

	isBanned (key: string, now = Date.now()): boolean {
		return (this.#entries.get(key)?.bannedUntil ?? 0) > now;
	}

	/** Counts a hit, false when the key is (now) banned */
	hit (key: string, now = Date.now()): boolean {
		let entry = this.#entries.get(key);
		if (!entry || now - entry.windowStart > this.#windowMs) {
			entry = { count: 0, windowStart: now, bannedUntil: entry?.bannedUntil ?? 0 };
			this.#entries.set(key, entry);
		}
		if (entry.bannedUntil > now) return false;
		entry.count += 1;
		if (entry.count > this.#limit) {
			entry.bannedUntil = now + this.#banMs;
			return false;
		}
		return true;
	}

	/** Drops the old entries, called periodically */
	sweep (now = Date.now()): void {
		for (const [key, entry] of this.#entries) {
			if (entry.bannedUntil <= now && now - entry.windowStart > this.#windowMs) this.#entries.delete(key);
		}
	}

	get size (): number {
		return this.#entries.size;
	}
}
