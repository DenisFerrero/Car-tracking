import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { FastifyBaseLogger } from "fastify";

// Whose X-Forwarded-For is believed (TRUST_PROXY): networks, addresses and names. The name of the
// reverse proxy on the docker network ("traefik") is resolved again every REFRESH_MS, its
// address changes when its container is created again: another container of the same network can't
// choose the address of its requests, and so pass the limits or get a tracker banned.

const NETWORKS: Record<string, [string, number, "ipv4" | "ipv6"][]> = {
	loopback: [["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"]],
	linklocal: [["169.254.0.0", 16, "ipv4"], ["fe80::", 10, "ipv6"]],
	uniquelocal: [["10.0.0.0", 8, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"], ["fc00::", 7, "ipv6"]]
};
const REFRESH_MS = 10e3;

type Resolve = (name: string) => Promise<string[]>;
const resolveName: Resolve = async name => (await lookup(name, { all: true })).map(item => item.address);

/** IPv4 written as IPv6 (::ffff:172.18.0.2) as the IPv4 it is */
const plain = (address: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;

function add (list: BlockList, item: string): boolean {
	const known = NETWORKS[item];
	if (known) {
		for (const [network, prefix, type] of known) list.addSubnet(network, prefix, type);
		return true;
	}
	const [address = "", prefix] = item.split("/");
	const version = isIP(address);
	if (version === 0) return false;
	const type = version === 4 ? "ipv4" : "ipv6";
	if (prefix === undefined) list.addAddress(address, type);
	else list.addSubnet(address, Number(prefix), type);
	return true;
}

export class ProxyTrust {
	readonly #log: FastifyBaseLogger;
	readonly #resolve: Resolve;
	readonly #all: boolean;
	readonly #fixed = new BlockList();
	readonly #names: string[] = [];
	/** Addresses of the names; null: never resolved, the private networks meanwhile */
	#resolved: Set<string> | null = null;
	readonly #private = new BlockList();
	#timer: NodeJS.Timeout | null = null;

	constructor (value: string, log: FastifyBaseLogger, resolve: Resolve = resolveName) {
		this.#log = log;
		this.#resolve = resolve;
		this.#all = value === "true";
		add(this.#private, "uniquelocal");
		const items = value === "true" || value === "false" ? [] : value.split(",").map(item => item.trim()).filter(Boolean);
		for (const item of items) if (!add(this.#fixed, item)) this.#names.push(item);
	}

	async start (): Promise<void> {
		if (this.#names.length === 0) return;
		await this.refresh();
		// Not resolved: refused everybody, all the clients would share the address of the proxy and its limits
		if (this.#resolved === null) this.#log.warn({ proxy: this.#names }, "Reverse proxy of TRUST_PROXY not found: the private networks are trusted until it is");
		this.#timer = setInterval(() => void this.refresh(), REFRESH_MS).unref();
	}

	/** The names again; one that doesn't answer keeps the addresses of before */
	async refresh (): Promise<void> {
		const found = await Promise.all(this.#names.map(name => this.#resolve(name).catch(() => [])));
		const addresses = found.flat().map(plain);
		if (addresses.length > 0) this.#resolved = new Set(addresses);
	}

	trusts (address: string): boolean {
		if (this.#all) return true;
		const ip = plain(address);
		const version = isIP(ip);
		if (version === 0) return false;
		const type = version === 4 ? "ipv4" : "ipv6";
		if (this.#fixed.check(ip, type)) return true;
		if (this.#names.length === 0) return false;
		return this.#resolved ? this.#resolved.has(ip) : this.#private.check(ip, type);
	}

	close (): void {
		if (this.#timer) clearInterval(this.#timer);
	}
}
