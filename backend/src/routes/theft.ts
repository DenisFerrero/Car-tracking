import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { badRequest, conflict, notFound, parse } from "../http/errors.ts";
import { requireRecentLogin } from "../http/session.ts";
import { LOCALES } from "../i18n.ts";
import { requireDevice, requireTracker } from "../services/access.ts";
import { seeDevice } from "../services/incidents.ts";
import { deviceName } from "../services/notifier.ts";
import { theftReport } from "../services/theft-report.ts";
import { announceTheft, endTheft, openTheft, startTheft, theftTrack } from "../services/theft.ts";
import { idParams } from "./devices.ts";
import { MAX_ACTIVE_LINKS, activeLinks, createLink } from "./links.ts";

// A stolen car, for its owner: declared at once (no recent login, every minute counts), ended and
// shown to others by link only with one: a thief with the phone would do it. The link for the
// police shows plate and route, up to 72 hours; the report is a page to print.

/** The route begins at most this long before the theft was declared */
const MAX_BEFORE_MS = 7 * 86400e3;
const REPORT_POSITIONS = 20;
const REPORT_ADDRESS_BUDGET_MS = 5000;
const KEEP_LISTED = 10;

const reportParams = idParams.extend({ theftId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

export function registerTheftRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql } = ctx;

	const state = async (id: number) => {
		const theft = await openTheft(sql, id);
		const [device] = await sql<{ plate: string; vin: string }[]>`SELECT plate, vin FROM devices WHERE id = ${id}`;
		return {
			theft,
			...device!,
			links: theft ? await activeLinks(sql, id, theft.id) : [],
			maxLinks: MAX_ACTIVE_LINKS,
			past: await sql`
				SELECT id::int AS id, started_at AS "startedAt", since, ended_at AS "endedAt" FROM thefts
				WHERE device_id = ${id} AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT ${KEEP_LISTED}`
		};
	};

	app.get("/api/devices/:id/theft", async (request) => {
		const { id } = parse(idParams, request.params);
		// Also without the tracker, taken off after a theft: the reports stay
		await requireDevice(sql, request.auth!.user, id, "owner");
		return state(id);
	});

	app.post("/api/devices/:id/theft", async (request) => {
		const { id } = parse(idParams, request.params);
		parse(z.strictObject({}), request.body ?? {});
		await requireTracker(sql, request.auth!.user, id);
		if (!await startTheft(ctx, id, request.auth!.user.id)) throw conflict("The theft is already declared", "theft_active");
		// Who declares it knows about the alarm
		await seeDevice(ctx, id, request.auth!.user.id);
		request.log.info({ deviceId: id }, "Theft declared");
		return state(id);
	});

	/** From when the route is of the thief */
	app.patch("/api/devices/:id/theft", async (request) => {
		const { id } = parse(idParams, request.params);
		const { since } = parse(z.strictObject({ since: z.iso.datetime({ offset: true }).transform(value => new Date(value)) }), request.body);
		await requireTracker(sql, request.auth!.user, id);
		const theft = await openTheft(sql, id);
		if (!theft) throw notFound("No theft in progress");
		if (since.getTime() > Date.now() || since.getTime() < theft.startedAt.getTime() - MAX_BEFORE_MS) {
			throw badRequest("In the week before the theft was declared", "theft_since");
		}
		// An earlier start shows more of the owner's own trips to who has the link
		if (since < theft.since) requireRecentLogin(request);
		await sql`UPDATE thefts SET since = ${since} WHERE id = ${theft.id}`;
		await announceTheft(ctx, id);
		return state(id);
	});

	/** Car found */
	app.delete("/api/devices/:id/theft", async (request) => {
		const { id } = parse(idParams, request.params);
		await requireTracker(sql, request.auth!.user, id);
		requireRecentLogin(request);
		if (!await endTheft(ctx, id, request.auth!.user.id)) throw notFound("No theft in progress");
		request.log.info({ deviceId: id }, "Theft over");
		return state(id);
	});

	/** Link for the police: its address is returned only now */
	app.post("/api/devices/:id/theft/links", async (request) => {
		const { id } = parse(idParams, request.params);
		const body = parse(z.strictObject({ hours: z.number().int().min(1).max(72), label: z.string().trim().max(40).default("") }), request.body);
		await requireTracker(sql, request.auth!.user, id);
		requireRecentLogin(request);
		const theft = await openTheft(sql, id);
		if (!theft) throw notFound("No theft in progress");
		const created = await createLink(ctx, id, request.auth!.user.id, body, theft.id);
		return { ...await state(id), url: created.url, expiresAt: created.expiresAt };
	});

	/** Page to print, in progress or over */
	app.get("/api/devices/:id/theft/:theftId/report", async (request, reply) => {
		const { id, theftId } = parse(reportParams, request.params);
		const { locale } = parse(z.strictObject({ locale: z.enum(LOCALES).default("en") }), request.query);
		await requireDevice(sql, request.auth!.user, id, "owner");
		const [row] = await sql<{ started_at: Date; since: Date; ended_at: Date | null; name: string; imei: string | null; plate: string; vin: string; vehicle_model: string }[]>`
			SELECT t.started_at, t.since, t.ended_at, d.name, d.imei, d.plate, d.vin, d.vehicle_model
			FROM thefts t JOIN devices d ON d.id = t.device_id WHERE t.id = ${theftId} AND t.device_id = ${id}`;
		if (!row) throw notFound("Theft not found");
		const track = await theftTrack(sql, id, row.since, row.ended_at);
		const last = track.slice(-REPORT_POSITIONS).reverse();
		const addresses = await ctx.places.addresses(last, locale, REPORT_ADDRESS_BUDGET_MS);
		const now = new Date();
		const file = `${locale === "it" ? "furto" : "theft"}-${(row.plate || deviceName(row)).replace(/[^\p{L}\p{N}_-]+/gu, "_")}-${now.toISOString().slice(0, 10)}.html`;
		reply.header("content-disposition", `attachment; filename="${encodeURIComponent(file)}"`);
		reply.type("text/html; charset=utf-8");
		return reply.send(theftReport({
			locale, timeZone: ctx.config.TIMEZONE, name: deviceName(row), model: row.vehicle_model, plate: row.plate, vin: row.vin, imei: row.imei ?? "",
			startedAt: row.started_at, since: row.since, endedAt: row.ended_at, track,
			last: last.map((point, i) => ({ ...point, address: addresses[i] ?? null })), createdAt: now
		}));
	});
}
