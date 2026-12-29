import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import type { Context } from "./context.ts";
import type { Gateway } from "./tracker/gateway.ts";
import { ApiError, errorHandler } from "./http/errors.ts";
import { ProxyTrust } from "./http/proxy.ts";
import { Sessions, isApiRoute, registerAuth } from "./http/session.ts";
import { registerAccountRoutes } from "./routes/account.ts";
import { registerAdminRoutes } from "./routes/admin.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerDashboardRoutes } from "./routes/dashboards.ts";
import { registerDataRoutes } from "./routes/data.ts";
import { registerDeviceRoutes } from "./routes/devices.ts";
import { registerFirmwareRoutes } from "./routes/firmware.ts";
import { registerLinkRoutes } from "./routes/links.ts";
import { registerTileRoutes, tileUrl } from "./routes/tiles.ts";
import { registerParkingRoutes } from "./routes/parking.ts";
import { registerRefuelRoutes } from "./routes/refuels.ts";
import { registerExpenseRoutes } from "./routes/expenses.ts";
import { registerDocumentRoutes } from "./routes/documents.ts";
import { registerStationRoutes } from "./routes/stations.ts";
import { registerPlaceRoutes } from "./routes/places.ts";
import { registerSummaryRoutes } from "./routes/summary.ts";
import { registerVehicleRoutes } from "./routes/vehicle.ts";
import { registerFriendRoutes } from "./routes/friends.ts";
import { registerGeofenceRoutes } from "./routes/geofences.ts";
import { registerIncidentRoutes } from "./routes/incidents.ts";
import { registerTheftRoutes } from "./routes/theft.ts";
import { registerNotificationRoutes } from "./routes/notifications.ts";
import { registerPhoneRoutes } from "./routes/phones.ts";
import { addressKey } from "./services/throttle.ts";

// HTTP server: REST API (/api), realtime channel (/api/live), binary WebSocket of the
// trackers (/tracker) and the Flutter web app. TLS is terminated by the proxy (Traefik).
//
// Protections, cheapest first: rate limit per client address (in memory, before any
// session lookup), body and parameter size limits, timeouts against slow clients,
// session and stage of every /api route, zod validation of every input.

/**
 * Largest WebSocket message buffered: the messages of /api/live are under 200 characters, the
 * frames of the trackers under MAX_FRAME_SIZE (the gateway closes above twice that)
 */
const MAX_WS_MESSAGE = 8 * 1024;
/** Longest wait of the health check for the database */
const HEALTH_TIMEOUT = 3000;

/**
 * The client asked for something under /api, whatever the spelling (percent-encoding, case,
 * repeated slashes). Only for choices that grant nothing (counting a request in the rate
 * limit, JSON or the web app for a path without a route): access is decided on the route.
 */
export function looksLikeApi (url: string): boolean {
	let decoded = url.split("?", 1)[0]!;
	// Also encoded more than once (%2561 = %61 = a)
	for (let round = 0; round < 3 && decoded.includes("%"); round++) {
		try {
			decoded = decodeURIComponent(decoded);
		} catch {
			// Malformed encoding: as decoded so far
			break;
		}
	}
	decoded = decoded.toLowerCase().replace(/\/{2,}/g, "/");
	return decoded === "/api" || decoded.startsWith("/api/");
}

/**
 * A request in the logs: method and route pattern. The address holds the tokens of the public
 * links, coordinates and login codes, the client its IP
 */
export function loggedRequest (request: { method?: string; routeOptions?: { url?: string | undefined } }) {
	return { method: request.method, route: request.routeOptions?.url ?? "(none)" };
}

export function createLogger (level: string) {
	return {
		level,
		// Tokens and cookies never end up in the logs
		redact: ["req.headers.authorization", "req.headers.cookie", "res.headers[\"set-cookie\"]"],
		serializers: { req: loggedRequest }
	};
}

export async function buildApp (ctx: Context, gateway: Gateway): Promise<FastifyInstance> {
	const { config } = ctx;
	const proxy = new ProxyTrust(config.TRUST_PROXY, ctx.log);
	await proxy.start();
	const app = Fastify({
		loggerInstance: ctx.log,
		trustProxy: address => proxy.trusts(address),
		bodyLimit: 64 * 1024,
		// Overlong parameters (tokens of the public links) reach the validation: 404, not 414
		routerOptions: { maxParamLength: 1500 },
		// Slow clients (slowloris): the whole request within a minute (a document from a mobile
		// network), idle sockets closed
		requestTimeout: 60e3,
		connectionTimeout: 120e3,
		keepAliveTimeout: 65e3,
		onProtoPoisoning: "error",
		onConstructorPoisoning: "error"
	});
	app.setErrorHandler(errorHandler);
	app.addHook("onClose", async () => proxy.close());
	// Slow requests in the platform log, by route pattern; not the WebSockets (they last as
	// long as the connection) nor the paths without a route
	app.addHook("onResponse", async (request, reply) => {
		const route = request.routeOptions.url;
		if (route === undefined || request.headers.upgrade === "websocket") return;
		ctx.platformLog.request(request.method, route, reply.statusCode, reply.elapsedTime);
	});

	// Tiles from the cache of the server or from the provider
	const tileOrigin = new URL(tileUrl(config).replace(/\{[a-z]\}/g, "a")).origin;
	await app.register(helmet, {
		contentSecurityPolicy: {
			directives: {
				defaultSrc: ["'self'"],
				// CanvasKit (WebAssembly) of Flutter, served by the backend
				scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
				styleSrc: ["'self'", "'unsafe-inline'"],
				imgSrc: ["'self'", "data:", "blob:", tileOrigin],
				// The fonts are in the app: Google would see the address of who opens a public link
				// blob: the document chosen by the user, read by the page itself before it is sent
				connectSrc: ["'self'", "blob:", tileOrigin],
				fontSrc: ["'self'"],
				workerSrc: ["'self'", "blob:"],
				frameAncestors: ["'none'"],
				objectSrc: ["'none'"],
				baseUri: ["'self'"],
				// Only behind TLS: on plain http (local tests) it would break every request
				upgradeInsecureRequests: config.PUBLIC_URL.startsWith("https://") ? [] : null
			}
		},
		crossOriginEmbedderPolicy: false,
		// Only the origin, never the path: the OSM tile policy requires the Referer of web apps
		referrerPolicy: { policy: "strict-origin-when-cross-origin" },
		strictTransportSecurity: config.PUBLIC_URL.startsWith("https://") ? { maxAge: 31536000 } : false
	});
	await app.register(cookie);
	// Before the hooks that can refuse a request (rate limit, session): its own hook marks the
	// upgrade requests, and only those marked get their socket closed after a refusal (a 401 or
	// 429 on /api/live would otherwise leave the connection open)
	await app.register(websocket, { options: { maxPayload: MAX_WS_MESSAGE } });

	// The global rate limit is an application hook added before the one of the sessions: a
	// flood of random tokens never reaches the database (route hooks would run after the
	// session lookup). The routes that verify secrets add stricter limits in their config.
	// The trackers have their own limits (src/tracker/gateway.ts). Only the API and the health
	// check count: the files of the web app never touch the database, and one load of the
	// Flutter app asks dozens of them (a few reloads behind one address would hit the limit).
	await app.register(rateLimit, {
		global: false,
		errorResponseBuilder: (_request, context) => new ApiError(429, "rate_limited", `Too many requests, retry in ${context.after}`)
	});
	// createRateLimit only counts: the stricter route limits still run after it
	const globalLimit = app.createRateLimit({ max: config.RATE_LIMIT, timeWindow: "1 minute" });
	// A map asks dozens of tiles at a time: their own limit
	// (the address as the default key: IPv6 by its /64)
	const tileLimit = app.createRateLimit({ max: config.MAP_TILE_RATE_LIMIT, timeWindow: "1 minute", keyGenerator: request => `tiles:${addressKey(request.ip)}` });
	// Decided on the route found by the router (it decodes the path: /%61pi/... reaches /api/...),
	// never on the raw address alone; the paths without a route count too (scanners)
	app.addHook("onRequest", async (request, reply) => {
		const route = request.routeOptions.url;
		if (route !== undefined && !isApiRoute(route) && route !== "/healthz" && !looksLikeApi(request.url)) return;
		const limit = await (route?.startsWith("/api/tiles/") ? tileLimit : globalLimit)(request);
		if (limit.isAllowed || !limit.isExceeded) return;
		reply.header("retry-after", limit.ttlInSeconds);
		throw new ApiError(429, "rate_limited", `Too many requests, retry in ${limit.ttlInSeconds} seconds`);
	});
	registerAuth(app, ctx.sessions, config);

	// Healthy when the database answers: without it no request can be served (Docker marks
	// the container unhealthy, the compose and the monitoring see it)
	app.get("/healthz", { config: { auth: "none" } }, async (_request, reply) => {
		let timer: NodeJS.Timeout | undefined;
		const database = await Promise.race([
			ctx.sql`SELECT 1`.then(() => true, () => false),
			new Promise<boolean>(resolve => timer = setTimeout(() => resolve(false), HEALTH_TIMEOUT))
		]);
		clearTimeout(timer);
		reply.code(database ? 200 : 503);
		return { ok: database, database };
	});

	app.get("/api/config", { config: { auth: "none" } }, async () => ({
		appName: config.APP_NAME,
		mapTileUrl: tileUrl(config),
		mapAttribution: config.MAP_ATTRIBUTION,
		simBudgetMb: config.SIM_BUDGET_MB,
		offlineAfterHours: config.OFFLINE_AFTER_HOURS,
		cellGeolocation: config.CELL_GEOLOCATION_URL !== "" || config.OPENCELLID_TOKEN !== "",
		// Licence of the positions of the cells (CC BY-SA 4.0): shown with them
		cellAttribution: config.OPENCELLID_TOKEN ? "OpenCelliD (CC BY-SA 4.0)" : null,
		// Documents of the vehicles (DOCUMENTS_DIR)
		documents: ctx.documents.enabled,
		// Push notifications: Firebase of the Android app (null = only inside the app), key of Web Push
		push: ctx.push.config
	}));

	// Trackers: one binary frame of the protocol per WebSocket message
	app.get("/tracker", { websocket: true }, (socket, request) => gateway.handleWebSocket(socket, request.ip));

	// Realtime channel of the app. Browsers can't set headers on a WebSocket: cookie
	// sessions are accepted only from the platform origin (no cross-site hijacking).
	app.get("/api/live", { websocket: true }, (socket, request) => {
		if (Sessions.tokenOf(request)?.viaCookie && request.headers.origin !== config.PUBLIC_URL) {
			socket.close(4003, "bad origin");
			return;
		}
		void ctx.hub.attach(socket, request.auth!).catch(error => {
			request.log.warn({ err: error }, "Realtime connection failed");
			socket.close(1011, "unavailable");
		});
	});

	registerAuthRoutes(app, ctx);
	registerAccountRoutes(app, ctx);
	registerAdminRoutes(app, ctx);
	registerDeviceRoutes(app, ctx, gateway);
	registerPhoneRoutes(app, ctx);
	registerFriendRoutes(app, ctx);
	registerFirmwareRoutes(app, ctx);
	registerDataRoutes(app, ctx);
	registerVehicleRoutes(app, ctx);
	registerRefuelRoutes(app, ctx);
	registerExpenseRoutes(app, ctx);
	registerDocumentRoutes(app, ctx);
	registerStationRoutes(app, ctx);
	registerPlaceRoutes(app, ctx);
	registerParkingRoutes(app, ctx);
	registerLinkRoutes(app, ctx);
	registerTileRoutes(app, ctx);
	registerSummaryRoutes(app, ctx);
	registerDashboardRoutes(app, ctx);
	registerGeofenceRoutes(app, ctx);
	registerNotificationRoutes(app, ctx);
	registerIncidentRoutes(app, ctx);
	registerTheftRoutes(app, ctx);

	if (config.WEB_ROOT) {
		const root = path.resolve(config.WEB_ROOT);
		if (!fs.existsSync(path.join(root, "index.html"))) throw new Error(`WEB_ROOT ${root} has no index.html`);
		await app.register(fastifyStatic, {
			root,
			wildcard: true,
			// .br / .gz files written by scripts/compress-web.ts at build time
			preCompressed: true,
			// The Flutter build has no content hashes in the file names (main.dart.js...):
			// every file is revalidated (ETag), an update is never mixed with old files
			setHeaders: (reply) => {
				reply.header("cache-control", "no-cache");
			}
		});
	}
	// Always ours: the default one writes the whole address in the log
	app.setNotFoundHandler((request, reply) => {
		if (config.WEB_ROOT && request.method === "GET" && !looksLikeApi(request.url)) return reply.sendFile("index.html");
		return reply.status(404).send({ error: "not_found", message: "Not found" });
	});

	return app;
}
