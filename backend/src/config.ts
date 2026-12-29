import fs from "node:fs";
import { z } from "zod";

// Every setting comes from the environment (.env in development, docker compose in
// production). Invalid values stop the process at startup.
//
// Secrets in production come from files mounted read-only (NAME_FILE instead of NAME): the
// environment of a container can be read by every container that sees the Docker API
// (the proxies and the monitoring of homelab-edge).

const list = z.string().transform(value => value.split(",").map(item => item.trim()).filter(Boolean));

const schema = z.object({
	NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
	HOST: z.string().default("0.0.0.0"),
	PORT: z.coerce.number().int().min(0).max(65535).default(4000),
	LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

	// Address of the database; the password can come from DATABASE_PASSWORD(_FILE), the file
	// of homelab-edge (database/data/secrets/db_<account>)
	DATABASE_URL: z.string().url(),
	// Limits of every connection of the backend, in milliseconds (0 = none): a statement, the
	// wait for a lock, a transaction left open doing nothing. A slow or blocked query can't hold
	// the connections of the pool; the long maintenance (migrations, removals, OpenCelliD)
	// raises them for itself (src/db.ts)
	DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(30000),
	DATABASE_LOCK_TIMEOUT_MS: z.coerce.number().int().min(0).default(10000),
	DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(0).default(60000),

	// Secret of the platform (min 32 characters): device keys and pairing codes are
	// derived from it. Changing it means reprogramming every tracker.
	CRYPTO_MASTER_KEY: z.string().min(32),

	// Public address of the platform, e.g. https://tracking.example.com: allowed origin of the
	// browser requests, address of the web app and of the login callback
	PUBLIC_URL: z.string().url().transform(value => value.replace(/\/+$/, "")),

	// Login with OpenID Connect (Authelia of homelab-edge): issuer,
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
	// After the database of Authelia was created again every user has a new identifier: until the end
	// of this day (YYYY-MM-DD) the accounts are found again by email. Empty = never: an address
	// given to another person in lldap must not open the account of the previous one
	OIDC_RELINK_UNTIL: z.union([z.literal(""), z.iso.date()]).default(""),
	// Development only: certificate (PEM) of the self-signed Authelia to trust
	OIDC_CA_FILE: z.string().default(""),
	// Page of the users and groups (lldap), linked from the administration page
	USERS_ADMIN_URL: z.string().default(""),
	APP_NAME: z.string().default("Car Tracking"),
	// Proxies in front of the backend (Traefik): the client address comes from X-Forwarded-For.
	// Names (resolved again now and then), IPs, networks or loopback/linklocal/uniquelocal, by commas
	TRUST_PROXY: z.string().default("loopback,uniquelocal"),

	// Flutter web build served by the backend, empty to disable
	WEB_ROOT: z.string().default(""),

	// Time zone of the daily totals, of the schedules and of the trip log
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
	// Suspicious silence (jammer, supply cut): minutes without a word in the middle of a trip, and
	// after the connection fell during an alarm
	SILENCE_TRIP_MINUTES: z.coerce.number().int().min(5).max(240).default(15),
	SILENCE_ALARM_MINUTES: z.coerce.number().int().min(5).max(240).default(10),
	// Monthly data plan of the SIM, for the traffic charts
	SIM_BUDGET_MB: z.coerce.number().positive().default(200),

	// Map tiles for the app, OpenStreetMap by default (fair use policy: light personal use)
	MAP_TILE_URL: z.string().default("https://tile.openstreetmap.org/{z}/{x}/{y}.png"),
	MAP_ATTRIBUTION: z.string().default("© OpenStreetMap contributors"),
	// Cache of the tiles on the server (src/routes/tiles.ts): the app asks the backend, which
	// downloads each tile once and keeps it as long as the provider allows. Empty = the app
	// asks MAP_TILE_URL directly. At most MAP_TILE_CACHE_MB, the least used tiles go first
	MAP_TILE_CACHE_DIR: z.string().default(""),
	MAP_TILE_CACHE_MB: z.coerce.number().int().min(10).default(2048),
	// Tiles per minute and client address (also without login: pages of the public links)
	MAP_TILE_RATE_LIMIT: z.coerce.number().int().positive().default(600),
	// Tiles downloaded from MAP_TILE_URL per minute by the whole server (cache misses of the
	// users and of the public links); above, the cached ones only
	MAP_TILE_DOWNLOAD_LIMIT: z.coerce.number().int().positive().default(300),

	// Optional geolocation of the serving cells, when a point has no GNSS fix:
	//  - OpenCelliD (CC BY-SA 4.0): the cells of the countries OPENCELLID_MCC (mobile country
	//    codes) and of those where the trackers have been in the last OPENCELLID_AUTO_DAYS days
	//    (0 = only OPENCELLID_MCC; OPENCELLID_MCC empty = only those), downloaded every OPENCELLID_REFRESH_DAYS days with the free
	//    token of an account, looked up locally (nothing leaves the server);
	//  - CELL_GEOLOCATION_URL (MLS compatible API, e.g. BeaconDB) for the cells missing there:
	//    the cell ids are sent to that service.
	// Both empty = disabled.
	OPENCELLID_TOKEN: z.string().default(""),
	OPENCELLID_MCC: list.pipe(z.array(z.string().regex(/^\d{3}$/, "mobile country codes, e.g. 222"))).default(["222"]),
	OPENCELLID_REFRESH_DAYS: z.coerce.number().int().min(7).max(365).default(30),
	OPENCELLID_AUTO_DAYS: z.coerce.number().int().min(0).max(730).default(90),
	OPENCELLID_URL: z.string().url().default("https://opencellid.org/ocid/downloads"),
	CELL_GEOLOCATION_URL: z.string().default(""),

	// Folder of the backups of this database made by homelab-edge (read-only,
	// database/backups/<database> there): state of the last dump and of the integrity check
	// on the administration page. Empty = not shown
	BACKUP_DIR: z.string().default(""),
	// Folder of the documents and receipts of the vehicles, encrypted (src/services/documents.ts).
	// Empty = documents off, hidden in the app
	DOCUMENTS_DIR: z.string().default(""),
	// National average prices of the fuels (weekly survey of the Ministry, CSV), for the
	// costs of the trips. Empty = disabled
	FUEL_PRICES_URL: z.string().default("https://sisen.mase.gov.it/dgsaie/api/v1/weekly-prices/report/export?format=CSV&lang=it"),
	// Fuel stations of Italy and their prices (open data of the Ministry of Enterprises, a new
	// extraction every morning): the folder of anagrafica_impianti_attivi.csv and
	// prezzo_alle_8.csv. Empty = disabled
	FUEL_STATIONS_URL: z.string().default("https://www.mimit.gov.it/images/exportCSV/"),
	// Addresses of the positions: Photon (reverse geocoding on OpenStreetMap), the optional one of
	// homelab-edge (http://homelab-photon:2322). Empty = coordinates only: the positions of the
	// cars never go to a public service by default
	GEOCODING_URL: z.string().default(""),
	// GitHub repository of the project (owner/name): new firmware images and app versions
	// from its latest release. Empty = disabled. Optional token for the API rate limit
	GITHUB_REPO: z.string().regex(/^$|^[\w.-]+\/[\w.-]+$/, "owner/name").default(""),
	GITHUB_TOKEN: z.string().default(""),
	GITHUB_API_URL: z.string().url().default("https://api.github.com"),

	// Push notifications on Android (Firebase Cloud Messaging, docs/server/push.md): the key of
	// the service account of the Firebase project (secret) and the google-services.json of the
	// Android app, both as files. Without them notifications on Android only inside the app;
	// the browsers use Web Push, always available.
	FCM_SERVICE_ACCOUNT: z.string().default(""),
	FCM_APP: z.string().default(""),
	// Package of the Android app in the google-services.json
	ANDROID_PACKAGE: z.string().default("io.github.denisferrero.cartracking"),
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

/** Secrets that can come from a file: NAME_FILE (path) instead of NAME */
const SECRET_FILES = ["CRYPTO_MASTER_KEY", "DATABASE_PASSWORD", "GITHUB_TOKEN", "OPENCELLID_TOKEN", "FCM_SERVICE_ACCOUNT", "FCM_APP"] as const;
/** Without these the platform doesn't start; the others are optional, their file may be missing */
const REQUIRED_FILES = new Set<string>(["CRYPTO_MASTER_KEY", "DATABASE_PASSWORD"]);

/**
 * The environment with the secrets of the NAME_FILE files, the password of the database put
 * into DATABASE_URL. Used by the backend and by the scripts (provision, firmware…).
 */
export function readSecretFiles (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = { ...env };
	const issues: string[] = [];
	for (const name of SECRET_FILES) {
		const file = env[`${name}_FILE`];
		if (!file) continue;
		if (env[name]) {
			issues.push(`${name}: set ${name} or ${name}_FILE, not both`);
			continue;
		}
		try {
			result[name] = fs.readFileSync(file, "utf8").trim();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" || REQUIRED_FILES.has(name)) issues.push(`${name}_FILE: can't read ${file} (${code})`);
		}
	}
	if (issues.length > 0) throw new Error(`Invalid configuration:\n  ${issues.join("\n  ")}`);
	if (result.DATABASE_PASSWORD && result.DATABASE_URL) {
		try {
			const url = new URL(result.DATABASE_URL);
			url.password = result.DATABASE_PASSWORD;
			result.DATABASE_URL = url.toString();
		} catch {
			// Invalid address: reported by the validation
		}
	}
	delete result.DATABASE_PASSWORD;
	return result;
}

export function loadConfig (env: NodeJS.ProcessEnv = process.env): Config {
	const result = schema.superRefine(production).safeParse(readSecretFiles(env));
	if (!result.success) {
		const issues = result.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("\n  ");
		throw new Error(`Invalid configuration:\n  ${issues}`);
	}
	return result.data;
}
