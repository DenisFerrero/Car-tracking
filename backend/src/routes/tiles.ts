import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { notFound, parse } from "../http/errors.ts";
import { MAX_ZOOM, TileCache } from "../services/tiles.ts";

// Map tiles through the cache of the server (src/services/tiles.ts), only with
// MAP_TILE_CACHE_DIR. No login: the pages of the public links show the map too; the limit
// per client address is MAP_TILE_RATE_LIMIT (app.ts), not the one of the other routes.

/** Address of the tiles for the app: the cache of the server, or the provider directly */
export function tileUrl (config: Context["config"]): string {
	return config.MAP_TILE_CACHE_DIR ? `${config.PUBLIC_URL}/api/tiles/{z}/{x}/{y}` : config.MAP_TILE_URL;
}

const tileParams = z.strictObject({
	z: z.coerce.number().int().min(0).max(MAX_ZOOM),
	x: z.coerce.number().int().min(0),
	y: z.coerce.number().int().min(0)
});

export function registerTileRoutes (app: FastifyInstance, ctx: Context): void {
	const { config } = ctx;
	if (!config.MAP_TILE_CACHE_DIR) return;
	const cache = new TileCache(config.MAP_TILE_CACHE_DIR, config.MAP_TILE_URL, config.MAP_TILE_CACHE_MB, config.PUBLIC_URL,
		ctx.log.child({ component: "tiles" }));

	app.get("/api/tiles/:z/:x/:y", { config: { auth: "none" } }, async (request, reply) => {
		const params = parse(tileParams, request.params);
		if (params.x >= 2 ** params.z || params.y >= 2 ** params.z) throw notFound("No such tile");
		const tile = await cache.get(params.z, params.x, params.y);
		if (!tile) throw notFound("Tile not available");
		reply.header("cache-control", `public, max-age=${tile.maxAge}`).type(tile.type);
		return tile.data;
	});
}
