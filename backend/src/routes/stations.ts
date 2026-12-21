import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { parse } from "../http/errors.ts";
import { requireVehicle } from "../services/access.ts";
import { STATION_FUELS } from "../services/stations.ts";
import type { NearStation, StationFuel } from "../services/stations.ts";
import { idParams } from "./devices.ts";

// Fuel stations for the owner of a vehicle (src/services/stations.ts): the ones near the car with
// their prices of its fuel, and the ones where the car stopped on a day, for the price of a
// refuel. The fuel of the vehicle (a hybrid one fills petrol), or the one asked.

const DEFAULT_RADIUS_KM = 5;
const MAX_STATIONS = 30;
// The car at the pump: slower than this, or with the engine off
const STOPPED_KMH = 5;

const fuelOf = (fuelType: string | null): StationFuel | null =>
	fuelType === "hybrid" ? "petrol" : (STATION_FUELS as readonly string[]).includes(fuelType ?? "") ? fuelType as StationFuel : null;

export function registerStationRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql } = ctx;

	const vehicleFuel = async (id: number, asked: StationFuel | undefined) => {
		const [device] = await sql<{ fuel_type: string | null }[]>`SELECT fuel_type FROM devices WHERE id = ${id}`;
		return asked ?? fuelOf(device!.fuel_type);
	};

	/** Stations near the last position of the car, the nearest first */
	app.get("/api/devices/:id/stations", async (request) => {
		const { id } = parse(idParams, request.params);
		const query = parse(z.strictObject({
			fuel: z.enum(STATION_FUELS).optional(),
			radius: z.coerce.number().min(0.5).max(30).default(DEFAULT_RADIUS_KM)
		}), request.query);
		await requireVehicle(sql, request.auth!.user, id);
		const fuel = await vehicleFuel(id, query.fuel);
		const [position] = await sql<{ lat: number; lon: number; time: Date }[]>`
			SELECT lat, lon, time FROM positions WHERE device_id = ${id} AND lat IS NOT NULL AND NOT stale
			ORDER BY time DESC LIMIT 1`;
		const stations: NearStation[] = fuel && position
			? await ctx.stations.near(position.lat, position.lon, fuel, query.radius, MAX_STATIONS) : [];
		return { enabled: ctx.stations.enabled, extracted: await ctx.stations.extracted(), fuel, position: position ?? null, stations };
	});

	/** Stations where the car stopped on a day (local), the last visit first: the price of a refuel */
	app.get("/api/devices/:id/stations/visited", async (request) => {
		const { id } = parse(idParams, request.params);
		const query = parse(z.strictObject({
			day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => !Number.isNaN(Date.parse(value)), "invalid date"),
			fuel: z.enum(STATION_FUELS).optional()
		}), request.query);
		await requireVehicle(sql, request.auth!.user, id);
		const fuel = await vehicleFuel(id, query.fuel);
		if (!fuel) return { fuel, stations: [] };
		const tz = ctx.config.TIMEZONE;
		// About 150 m around each stop, then the real distance
		const stations = await sql<(NearStation & { visitedAt: Date })[]>`
			WITH stops AS (
				SELECT time, lat, lon FROM positions
				WHERE device_id = ${id} AND lat IS NOT NULL AND NOT stale AND (status <> 0 OR speed <= ${STOPPED_KMH})
					AND time >= (${query.day}::date::timestamp AT TIME ZONE ${tz})
					AND time < ((${query.day}::date + 1)::timestamp AT TIME ZONE ${tz})
			), visits AS (
				SELECT s.id, max(p.time) AS "visitedAt",
					min(2 * 6371 * asin(sqrt(power(sin(radians(s.lat - p.lat) / 2), 2) +
						cos(radians(p.lat)) * cos(radians(s.lat)) * power(sin(radians(s.lon - p.lon) / 2), 2)))) AS km
				FROM stops p JOIN fuel_stations s ON s.lat BETWEEN p.lat - 0.0015 AND p.lat + 0.0015
					AND s.lon BETWEEN p.lon - 0.0021 AND p.lon + 0.0021
				GROUP BY s.id
			)
			SELECT s.id, s.name, s.brand, s.address, s.city, s.lat, s.lon, round(v.km::numeric, 2)::float AS "distanceKm",
				max(pr.price) FILTER (WHERE pr.self) AS self, max(pr.price) FILTER (WHERE NOT pr.self) AS served,
				max(pr.updated_at) AS "updatedAt", v."visitedAt"
			FROM visits v JOIN fuel_stations s ON s.id = v.id
			JOIN fuel_station_prices pr ON pr.station_id = s.id AND pr.fuel = ${fuel}
			WHERE v.km <= 0.15
			GROUP BY s.id, v.km, v."visitedAt" ORDER BY v."visitedAt" DESC, v.km LIMIT 5`;
		return { fuel, stations };
	});
}
