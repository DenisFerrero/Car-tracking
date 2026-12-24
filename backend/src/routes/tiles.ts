import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { hashToken } from "../auth/secrets.ts";
import { ApiError, notFound, parse, unauthorized } from "../http/errors.ts";
import { addressKey } from "../services/throttle.ts";
import { MAX_ZOOM, TileCache } from "../services/tiles.ts";

// Map tiles through the cache of the server (src/services/tiles.ts), only with
// MAP_TILE_CACHE_DIR. The tiles already in the cache to anyone; the missing ones are
// downloaded from the provider only for a session or a valid public link (?link=<token>, its
// page shows the map too): a scanner without them can't make the server download the whole
// map and get it banned by OpenStreetMap. Limits: MAP_TILE_RATE_LIMIT per client address
// (app.ts), MAP_TILE_DOWNLOAD_LIMIT downloads a minute from the provider for the server,
// CLIENT_DOWNLOADS_PER_DAY downloads a day per client address (429 above it, cached tiles
// still served).

/** Address of the tiles for the app: the cache of the server, or the provider directly */
export function tileUrl (config: Context["config"]): string {
	return config.MAP_TILE_CACHE_DIR ? `${config.PUBLIC_URL}/api/tiles/{z}/{x}/{y}` : config.MAP_TILE_URL;
}

const tileParams = z.strictObject({
	z: z.coerce.number().int().min(0).max(MAX_ZOOM),
	x: z.coerce.number().int().min(0),
	y: z.coerce.number().int().min(0)
});
const tileQuery = z.strictObject({ link: z.string().regex(/^[A-Za-z0-9_-]{32,100}$/).optional() });

/** Validity of the public links asked by the maps, kept a minute (dozens of tiles per page) */
const LINK_CHECK_TTL = 60e3;
const LINK_CHECK_MAX = 1000;

export function registerTileRoutes (app: FastifyInstance, ctx: Context): void {
	const { config, sql } = ctx;
	if (!config.MAP_TILE_CACHE_DIR) return;
	const cache = new TileCache(config.MAP_TILE_CACHE_DIR, config.MAP_TILE_URL, config.MAP_TILE_CACHE_MB, config.PUBLIC_URL,
		ctx.log.child({ component: "tiles" }), config.MAP_TILE_DOWNLOAD_LIMIT);
	const links = new Map<string, { valid: boolean; until: number }>();

	async function validLink (token: string): Promise<boolean> {
		const hash = hashToken(token);
		const key = hash.toString("hex");
		const now = Date.now();
		const known = links.get(key);
		if (known && known.until > now) return known.valid;
		const [link] = await sql`SELECT 1 FROM live_links WHERE token_hash = ${hash} AND revoked_at IS NULL AND expires_at > now()
			AND user_id IN (SELECT id FROM users WHERE NOT disabled)`;
		if (links.size >= LINK_CHECK_MAX) links.clear();
		links.set(key, { valid: link !== undefined, until: now + LINK_CHECK_TTL });
		return link !== undefined;
	}

	app.get("/api/tiles/:z/:x/:y", { config: { auth: "none" } }, async (request, reply) => {
		const params = parse(tileParams, request.params);
		const query = parse(tileQuery, request.query);
		if (params.x >= 2 ** params.z || params.y >= 2 ** params.z) throw notFound("No such tile");
		const download = request.auth !== null || (query.link !== undefined && await validLink(query.link));
		const client = addressKey(request.ip);
		const tile = await cache.get(params.z, params.x, params.y, download && client);
		if (!tile && download && cache.limited(client)) throw new ApiError(429, "rate_limited", "Too many tiles downloaded today");
		if (!tile) throw download ? notFound("Tile not available") : unauthorized();
		reply.header("cache-control", `public, max-age=${tile.maxAge}`).type(tile.type);
		return tile.data;
	});
}
