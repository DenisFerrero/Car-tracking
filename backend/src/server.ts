import pino from "pino";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { buildApp, createLogger } from "./app.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { allowDecompression, allowLongStatements, connect, MAINTENANCE_TIMEOUT_MS, migrate, waitForDatabase } from "./db.ts";
import type { Sql } from "./db.ts";
import { oidcSettings, OidcClient } from "./auth/oidc.ts";
import { DeviceSecrets } from "./crypto/device.ts";
import { COMMAND } from "./protocol/protocol.ts";
import { Sessions, validSessions } from "./http/session.ts";
import { Alarms } from "./services/alarms.ts";
import { Cells } from "./services/cells.ts";
import { Commands } from "./services/commands.ts";
import { Firmware } from "./services/firmware.ts";
import { Documents } from "./services/documents.ts";
import { FuelPrices } from "./services/fuel.ts";
import { purgePresence } from "./services/drivers.ts";
import { FuelStations } from "./services/stations.ts";
import { Places } from "./services/places.ts";
import { WidgetUpdates } from "./services/widgets.ts";
import { Geofences } from "./services/geofences.ts";
import { Hub } from "./services/hub.ts";
import { Fcm, parseFirebaseApp, parseServiceAccount } from "./services/fcm.ts";
import type { FirebaseApp } from "./services/fcm.ts";
import { eachOf } from "./services/each.ts";
import { Notifier } from "./services/notifier.ts";
import { Push } from "./services/push.ts";
import { WebPush } from "./services/web-push.ts";
import { capturing, PlatformLog } from "./services/platform-log.ts";
import { Releases } from "./services/releases.ts";
import { runIncidents } from "./services/incidents.ts";
import { runParkings } from "./services/parking.ts";
import { runSilence } from "./services/silence.ts";
import { announceTheft, renewThefts } from "./services/theft.ts";
import { notifyLongStops } from "./services/stops.ts";
import { purgeLinks } from "./routes/links.ts";
import { sendMonthlySummaries } from "./services/summary.ts";
import { updateDailyStats } from "./services/daily.ts";
import { checkVehicles } from "./services/vehicle.ts";
import { Gateway } from "./tracker/gateway.ts";
import type { GatewayOptions } from "./tracker/gateway.ts";

const JOB_INTERVAL = 10 * 60e3;
const SHARE_JOB_INTERVAL = 60e3;
/** Alarms without an answer: the waits are of a few minutes */
const INCIDENT_JOB_INTERVAL = 30e3;
/** Notifications of new errors to the administrators per hour, the others only in the log */
const ADMIN_ALERTS_PER_HOUR = 6;

export interface Server {
	app: FastifyInstance;
	ctx: Context;
	gateway: Gateway;
	/** Address the server listens on, e.g. http://127.0.0.1:4000 */
	address: string;
	close (): Promise<void>;
}

async function applyRetention (sql: Sql, days: number, logDays: number): Promise<void> {
	await sql.begin(async tx => {
		// Removing a policy waits for its job, when TimescaleDB is running it (dropping chunks)
		await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
		for (const [table, keep] of [["positions", days], ["traffic", days], ["platform_log", logDays]] as const) {
			await tx`SELECT remove_retention_policy(${table}, if_exists => true)`;
			await tx`SELECT add_retention_policy(${table}, ${`${keep} days`}::interval)`;
		}
	});
}

/**
 * Ended temporary shares: removed with the arrival areas of the viewer on that device,
 * and the open connections of the viewer stop receiving the device
 */
export async function expireShares (ctx: Context): Promise<void> {
	const ended = await ctx.sql.begin(async tx => {
		const shares = await tx<{ device_id: number; user_id: number }[]>`
			DELETE FROM device_users WHERE expires_at <= now() RETURNING device_id, user_id`;
		// With the share or not at all: left behind, they would come back with a new share
		for (const { device_id: deviceId, user_id: userId } of shares) {
			await tx`DELETE FROM geofences WHERE device_id = ${deviceId} AND user_id = ${userId}`;
			await tx`DELETE FROM notification_settings WHERE device_id = ${deviceId} AND user_id = ${userId}`;
		}
		return shares;
	});
	await eachOf(new Set(ended.map(share => share.user_id)), userId => ctx.hub.refreshUser(userId));
}

/** Alarms saved and not told yet, then the push messages not sent yet */
export async function resumeDelivery (ctx: Context): Promise<void> {
	await ctx.alarms.resume();
	await ctx.push.resume();
}

/** Firebase from its two files, null without them. They are optional: a broken one never stops the server */
export function androidPush (config: Config, log: FastifyBaseLogger): { fcm: Fcm; app: FirebaseApp } | null {
	if (!config.FCM_SERVICE_ACCOUNT || !config.FCM_APP) return null;
	const read = <T>(file: string, work: () => T): T | null => {
		try {
			return work();
		} catch {
			// Without the reason: the parser quotes the text, and that is a secret
			log.error({ file }, "Push on Android off: the file of Firebase is not valid");
			return null;
		}
	};
	const fcm = read("fcm_service_account.json", () => new Fcm(parseServiceAccount(config.FCM_SERVICE_ACCOUNT), { token: config.FCM_TOKEN_URL, api: config.FCM_API_URL }));
	const app = read("google-services.json", () => parseFirebaseApp(config.FCM_APP, config.ANDROID_PACKAGE));
	return fcm && app ? { fcm, app } : null;
}

/** Longest wait at the shutdown for the jobs in progress */
const JOBS_DRAIN_MS = 5000;

/** Time of the last hourly part of the jobs */
let lastDailyRun = 0;

/** Runs the hourly part of the jobs at the next run (tests) */
export function resetDailyJobs (): void {
	lastDailyRun = 0;
}

/**
 * A periodic job that never runs twice at the same time: a run still going when the timer
 * fires again (e.g. the first summary of 400 days) makes that tick skip
 */
export function exclusive (work: () => Promise<unknown>): () => Promise<boolean> {
	let running = false;
	return async () => {
		if (running) return false;
		running = true;
		try {
			await work();
		} finally {
			running = false;
		}
		return true;
	};
}

/**
 * Periodic maintenance, every 10 minutes (the summaries and the checks every hour). Each step
 * on its own: a failing one is logged and the next ones run anyway. Resolves with the names of
 * the steps that failed.
 */
export async function runJobs (ctx: Context): Promise<string[]> {
	const log = ctx.log.child({ component: "jobs" });
	const failed: string[] = [];
	const step = async (name: string, work: () => Promise<unknown>) => {
		try {
			await work();
		} catch (error) {
			failed.push(name);
			log.error({ err: error, step: name }, "Job step failed");
		}
	};

	await step("offline", async () => {
		const silent = await ctx.sql<{ id: number }[]>`
			SELECT id FROM devices
			WHERE NOT offline_notified AND registered_at IS NOT NULL AND kind = 'tracker'
				AND last_seen_at < now() - ${`${ctx.config.OFFLINE_AFTER_HOURS} hours`}::interval
				AND EXISTS (SELECT 1 FROM device_users WHERE device_id = devices.id)`;
		// Marked with its notification: it can be the only sign of a tracker removed or jammed
		await eachOf(silent, ({ id }) => ctx.notifier.together(async (tx, notifier) => {
			const [device] = await tx<{ last_seen_at: Date }[]>`
				UPDATE devices SET offline_notified = true WHERE id = ${id} AND NOT offline_notified
					AND last_seen_at < now() - ${`${ctx.config.OFFLINE_AFTER_HOURS} hours`}::interval RETURNING last_seen_at`;
			if (device) await notifier.notifyDevice(id, "offline", device.last_seen_at);
		}));
	});
	await step("longStops", () => notifyLongStops(ctx));
	await step("thefts", () => renewThefts(ctx));
	// Summaries of the days and checks of the cars: every hour is enough
	if (Date.now() - lastDailyRun >= 3600e3) {
		lastDailyRun = Date.now();
		await step("dailyStats", () => updateDailyStats(ctx));
		await step("vehicles", () => checkVehicles(ctx));
		await step("monthlySummaries", () => sendMonthlySummaries(ctx));
		// Public data: each at most every 6 hours, failures only logged
		await step("fuel", () => ctx.fuel.refreshIfStale());
		await step("fuelStations", () => ctx.stations.refreshIfStale());
		await step("releases", () => ctx.releases.checkIfDue());
		await step("firmwareImages", () => ctx.firmware.prune());
		// Minutes for a country: in the background, one download at a time
		void ctx.cells.refreshIfStale().catch(error => ctx.log.warn({ err: error }, "OpenCelliD cells not checked"));
		await step("slowQueries", () => ctx.platformLog.snapshotQueries(ctx.sql));
		await step("links", () => purgeLinks(ctx));
		await step("documents", () => ctx.documents.tidy(ctx.sql));
		await step("driverPresence", () => purgePresence(ctx.sql, ctx.config.RETENTION_DAYS));
		await step("places", () => ctx.places.purge(ctx.config.PHONE_RETENTION_DAYS));
	}

	// Positions of the phones: shorter retention than the trackers. The ids as constants: with
	// a subquery TimescaleDB decompresses every compressed chunk to look for them
	await step("phonePositions", async () => {
		const phones = (await ctx.sql<{ id: number }[]>`SELECT id FROM devices WHERE kind = 'phone'`).map(row => row.id);
		if (phones.length === 0) return;
		await ctx.sql.begin(async tx => {
			await allowDecompression(tx);
			await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
			await tx`
				DELETE FROM positions WHERE device_id = ANY(${phones}::int[])
					AND time < now() - ${`${ctx.config.PHONE_RETENTION_DAYS} days`}::interval`;
		});
	});
	await step("pauses", () => ctx.sql`UPDATE devices SET paused_until = NULL WHERE paused_until < now()`);
	await step("sessions", () => ctx.sql`DELETE FROM sessions WHERE expires_at < now()`);
	await step("logins", () => ctx.sql`DELETE FROM oidc_logins WHERE expires_at < now() - interval '1 day'`);
	await step("authEvents", () => ctx.sql`DELETE FROM auth_events WHERE created_at < now() - interval '1 year'`);
	await step("notifications", () => ctx.sql`DELETE FROM notifications WHERE created_at < now() - interval '1 year'`);
	return failed;
}

export async function startServer (config: Config, output: FastifyBaseLogger = pino(createLogger(config.LOG_LEVEL)) as FastifyBaseLogger,
	trackerOptions: Partial<GatewayOptions> = {}): Promise<Server> {
	// Warnings and errors of every service (and of the requests) also in the platform log
	const platformLog = new PlatformLog(config.LOG_SLOW_REQUEST_MS, config.LOG_SLOW_QUERY_MS);
	const log = capturing(output, platformLog);
	// Missing client secret or certificate: stop before touching the database
	const oidc = new OidcClient(oidcSettings(config));
	const sql = connect(config.DATABASE_URL, {
		statementMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
		lockMs: config.DATABASE_LOCK_TIMEOUT_MS,
		idleInTransactionMs: config.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS
	});
	// After a restart of the whole server the shared PostgreSQL may still be starting
	await waitForDatabase(sql, (error, delayMs) => log.warn({ err: error, delayMs }, "Database not reachable yet, trying again"));
	await migrate(sql, message => log.info(message));
	await applyRetention(sql, config.RETENTION_DAYS, config.LOG_RETENTION_DAYS);
	// Statistics of the queries: used only when the database loads the library
	await sql`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`.catch(() => {});
	await platformLog.snapshotQueries(sql, false);
	const of = (component: string) => log.child({ component });

	const secrets = new DeviceSecrets(config.CRYPTO_MASTER_KEY);
	const commands = new Commands(sql, secrets, of("commands"));
	const hub = new Hub(sql, of("realtime"), commands, hashes => validSessions(sql, hashes, config.OIDC_REAUTH_DAYS));
	const firmware = new Firmware(sql, secrets, commands, hub, of("firmware"));
	// Android only with both files of Firebase; Web Push always
	const android = androidPush(config, log);
	if (!(config.FCM_SERVICE_ACCOUNT && config.FCM_APP) && (config.FCM_SERVICE_ACCOUNT || config.FCM_APP)) log.warn("Push on Android off: both FCM_SERVICE_ACCOUNT and FCM_APP are needed");
	const push = new Push(sql, of("push"), android, new WebPush(config.CRYPTO_MASTER_KEY, config.PUBLIC_URL), config.TIMEZONE, config.OIDC_REAUTH_DAYS);
	const places = new Places(sql, of("places"), config.GEOCODING_URL);
	const documents = new Documents(of("documents"), config.DOCUMENTS_DIR, config.CRYPTO_MASTER_KEY);
	await documents.start();
	const notifier = new Notifier(sql, hub, push, places);
	const widgets = new WidgetUpdates(push);
	// Entries recorded so far wait in memory until here
	const alerts: number[] = [];
	platformLog.start(sql, async errors => {
		const now = Date.now();
		while (alerts.length > 0 && now - alerts[0]! > 3600e3) alerts.shift();
		if (alerts.length >= ADMIN_ALERTS_PER_HOUR) return;
		alerts.push(now);
		await notifier.notifyAdmins(errors);
	});
	const ctx: Context = {
		config,
		sql,
		log,
		secrets,
		oidc,
		sessions: new Sessions(sql, config, hub),
		hub,
		commands,
		firmware,
		notifier,
		alarms: new Alarms(sql, of("tracker"), hub, notifier),
		push,
		geofences: new Geofences(sql, notifier, config.TIMEZONE),
		fuel: new FuelPrices(sql, of("fuel"), config.FUEL_PRICES_URL),
		stations: new FuelStations(sql, of("stations"), config.FUEL_STATIONS_URL),
		places,
		documents,
		widgets,
		releases: new Releases(sql, of("releases"), firmware, notifier, { repo: config.GITHUB_REPO, apiUrl: config.GITHUB_API_URL, token: config.GITHUB_TOKEN }),
		cells: new Cells(sql, of("cells"), config.CELL_GEOLOCATION_URL, {
			token: config.OPENCELLID_TOKEN, mcc: config.OPENCELLID_MCC, refreshDays: config.OPENCELLID_REFRESH_DAYS,
			autoDays: config.OPENCELLID_AUTO_DAYS, url: config.OPENCELLID_URL
		}),
		platformLog
	};

	// The answer of the tracker of a stolen car: "waiting" becomes "active" on the open page
	commands.onChange((deviceId, row) => {
		if (row.result === null || !row.payload.some(item => item.id === COMMAND.THEFT)) return;
		void announceTheft(ctx, deviceId).catch(error => log.warn({ err: error, deviceId }, "State of a theft not told"));
	});

	const gateway = new Gateway(ctx, ctx.cells, trackerOptions);
	commands.setDownlink(gateway);
	firmware.setDownlink(gateway);

	const app = await buildApp(ctx, gateway);
	const address = await app.listen({ host: config.HOST, port: config.PORT });
	log.info({ publicUrl: config.PUBLIC_URL, androidPush: android !== null }, "Car tracking backend ready");

	const jobsLog = of("jobs");
	// A run still going when the timer fires again: that tick is skipped
	const working = new Set<Promise<unknown>>();
	const every = (work: () => Promise<unknown>, ms: number, failure: string) => {
		const run = exclusive(work);
		return setInterval(() => {
			const current: Promise<unknown> = run().catch(error => jobsLog.error({ err: error }, failure)).finally(() => working.delete(current));
			working.add(current);
		}, ms);
	};
	const startedAt = Date.now();
	const jobs = [
		every(() => runJobs(ctx), JOB_INTERVAL, "Jobs failed"),
		every(() => expireShares(ctx), SHARE_JOB_INTERVAL, "Share expiry failed"),
		// Parking reminders: the minute matters
		every(() => runParkings(ctx), SHARE_JOB_INTERVAL, "Parking job failed"),
		every(() => runSilence(ctx, gateway, startedAt), SHARE_JOB_INTERVAL, "Check of the silent trackers failed"),
		every(() => runIncidents(ctx), INCIDENT_JOB_INTERVAL, "Alarms without an answer not told again"),
		every(() => resumeDelivery(ctx), SHARE_JOB_INTERVAL, "Alarms waiting not told")
	];
	// Alarms and push messages that a stop of the server left behind
	void resumeDelivery(ctx).catch(error => jobsLog.error({ err: error }, "Alarms waiting not told"));

	return {
		app,
		ctx,
		gateway,
		address,
		async close () {
			for (const job of jobs) clearInterval(job);
			let drain: NodeJS.Timeout | undefined;
			await Promise.race([Promise.all(working), new Promise(resolve => { drain = setTimeout(resolve, JOBS_DRAIN_MS); })]);
			clearTimeout(drain);
			widgets.close();
			// The trackers first: the frames already received are saved while the database and
			// the realtime channel are still there
			await gateway.close();
			await ctx.alarms.close();
			await push.close();
			hub.close();
			await app.close();
			await platformLog.stop();
			await sql.end({ timeout: 5 });
		}
	};
}
