import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { parse } from "../http/errors.ts";
import { DEFAULT_LOCALE, isLocale } from "../i18n.ts";

// Address of a point for the app (where the car is now, its parking), in the language of the
// user; null without GEOCODING_URL or when Photon knows nothing there (src/services/places.ts)

export function registerPlaceRoutes (app: FastifyInstance, ctx: Context): void {
	app.get("/api/places", async (request) => {
		const { lat, lon } = parse(z.strictObject({
			lat: z.coerce.number().min(-90).max(90),
			lon: z.coerce.number().min(-180).max(180)
		}), request.query);
		const locale = request.auth!.user.locale;
		return { address: await ctx.places.address(lat, lon, isLocale(locale) ? locale : DEFAULT_LOCALE) };
	});
}
