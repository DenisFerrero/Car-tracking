import { z } from "zod";

// Every setting comes from the environment (.env in development, docker compose in
// production). Invalid values stop the process at startup.

const list = z.string().transform(value => value.split(",").map(item => item.trim()).filter(Boolean));

const schema = z.object({
	NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
	HOST: z.string().default("0.0.0.0"),
	PORT: z.coerce.number().int().min(0).max(65535).default(4000),
	LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

	DATABASE_URL: z.string().url(),

	// Secret of the platform (min 32 characters): device keys and pairing codes are
	// derived from it. Changing it means reprogramming every tracker.
	CRYPTO_MASTER_KEY: z.string().min(32),

	// Public address of the platform, e.g. https://tracking.example.com: allowed origin of the
	// browser requests, address of the web app and of the login callback
	PUBLIC_URL: z.string().url().transform(value => value.replace(/\/+$/, "")),

	// Login with OpenID Connect (Authelia of homelab-edge or of the kit in edge/): issuer,
	// client id and secret (file mounted read-only, or the value), groups of the users and of
	// the administrators (read at every login). The callback is PUBLIC_URL/api/auth/oidc/callback
	OIDC_ISSUER: z.string().url().transform(value => value.replace(/\/+$/, "")),
	OIDC_CLIENT_ID: z.string().min(1).default("car-tracking"),
	OIDC_CLIENT_SECRET_FILE: z.string().default(""),
	OIDC_CLIENT_SECRET: z.string().default(""),
	OIDC_ACCESS_GROUP: z.string().min(1).default("car-tracking"),
	OIDC_ADMIN_GROUP: z.string().min(1).default("car-tracking-admin"),
	// The sessions end when the last login at the provider is older: groups checked again,
	// users removed in lldap out
	OIDC_REAUTH_DAYS: z.coerce.number().int().min(1).max(180).default(30),
	// Development only: certificate (PEM) of the self-signed Authelia to trust
	OIDC_CA_FILE: z.string().default(""),
	// Page of the users and groups (lldap), linked from the administration page
	USERS_ADMIN_URL: z.string().default(""),
	APP_NAME: z.string().default("Car Tracking"),
	// Proxies in front of the backend (Traefik): the client address comes from X-Forwarded-For
	TRUST_PROXY: z.string().default("loopback,uniquelocal"),

	// Android app: package name and SHA-256 fingerprints of the signing certificates
	// (Digital Asset Links, /.well-known/assetlinks.json)
	ANDROID_PACKAGE: z.string().default("com.cartracking.app"),
	ANDROID_CERT_SHA256: list.default([]),

	// Flutter web build served by the backend, empty to disable
	WEB_ROOT: z.string().default(""),

	// Time zone of the daily totals and of the times in the push notifications
	TIMEZONE: z.string().refine(value => {
		try {
			new Intl.DateTimeFormat("en", { timeZone: value });
			return true;
		} catch {
			return false;
		}
	}, "unknown time zone").default("Europe/Rome"),

	// Requests per minute and client address: every route, and the routes that verify
	// secrets (login, codes, pairing codes; claims and shares per 15 minutes)
	RATE_LIMIT: z.coerce.number().int().positive().default(300),
	AUTH_RATE_LIMIT: z.coerce.number().int().positive().default(10),

	// Data retention of the positions in days
	RETENTION_DAYS: z.coerce.number().int().min(7).default(365),
	// Phones are people: their positions are kept for less time
	PHONE_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
	// Log of the platform (errors, warnings, slow requests and queries) for the analysis
	// afterwards: days kept, thresholds in milliseconds of a slow request and of a slow
	// query (mean; pg_stat_statements loaded by the database)
	LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
	LOG_SLOW_REQUEST_MS: z.coerce.number().int().min(1).default(1000),
	LOG_SLOW_QUERY_MS: z.coerce.number().int().min(1).default(100),
	// A tracker silent for longer is reported offline (heartbeat every 4 hours)
	OFFLINE_AFTER_HOURS: z.coerce.number().positive().default(9),
	// Monthly data plan of the SIM, for the traffic charts
	SIM_BUDGET_MB: z.coerce.number().positive().default(200),

	// Map tiles for the app, OpenStreetMap by default (fair use policy: light personal use)
	MAP_TILE_URL: z.string().default("https://tile.openstreetmap.org/{z}/{x}/{y}.png"),
	MAP_ATTRIBUTION: z.string().default("© OpenStreetMap contributors"),

	// Optional geolocation of the serving cells (MLS compatible API, e.g. BeaconDB):
	// cell ids are sent to that service. Empty = disabled.
	CELL_GEOLOCATION_URL: z.string().default(""),

	// Optional push notifications on Android (Firebase Cloud Messaging HTTP v1): path of the
	// service account JSON. Empty = notifications only inside the app.
	FCM_SERVICE_ACCOUNT_FILE: z.string().default(""),
	// Folder of the dumps of the "backup" service (read-only), for the administration page.
	// Empty = not shown
	BACKUP_DIR: z.string().default(""),
	// National average prices of the fuels (weekly survey of the Ministry, CSV), for the
	// costs of the trips. Empty = disabled
	FUEL_PRICES_URL: z.string().default("https://sisen.mase.gov.it/dgsaie/api/v1/weekly-prices/report/export?format=CSV&lang=it"),
	// GitHub repository of the project (owner/name): new firmware images and app versions
	// from its latest release. Empty = disabled. Optional token for the API rate limit
	GITHUB_REPO: z.string().regex(/^$|^[\w.-]+\/[\w.-]+$/, "owner/name").default(""),
	GITHUB_TOKEN: z.string().default(""),
	GITHUB_API_URL: z.string().url().default("https://api.github.com"),
	// Google endpoints, replaced only by the tests
	FCM_TOKEN_URL: z.string().url().default("https://oauth2.googleapis.com/token"),
	FCM_API_URL: z.string().url().default("https://fcm.googleapis.com")
});

export type Config = z.infer<typeof schema>;

/** Production: login only over TLS with the certificates of the system */
function production (config: Config, context: z.RefinementCtx): void {
	if (config.NODE_ENV !== "production") return;
	if (!config.OIDC_ISSUER.startsWith("https://")) context.addIssue({ code: "custom", path: ["OIDC_ISSUER"], message: "must be https in production" });
	if (!config.PUBLIC_URL.startsWith("https://")) context.addIssue({ code: "custom", path: ["PUBLIC_URL"], message: "must be https in production" });
	if (config.OIDC_CA_FILE) context.addIssue({ code: "custom", path: ["OIDC_CA_FILE"], message: "development only" });
}

export function loadConfig (env: NodeJS.ProcessEnv = process.env): Config {
	const result = schema.superRefine(production).safeParse(env);
	if (!result.success) {
		const issues = result.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("\n  ");
		throw new Error(`Invalid configuration:\n  ${issues}`);
	}
	return result.data;
}
