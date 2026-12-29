import type { FastifyBaseLogger } from "fastify";
import type { Config } from "./config.ts";
import type { Sql } from "./db.ts";
import type { DeviceSecrets } from "./crypto/device.ts";
import type { OidcClient } from "./auth/oidc.ts";
import type { Sessions } from "./http/session.ts";
import type { Alarms } from "./services/alarms.ts";
import type { Hub } from "./services/hub.ts";
import type { Cells } from "./services/cells.ts";
import type { Commands } from "./services/commands.ts";
import type { Firmware } from "./services/firmware.ts";
import type { Documents } from "./services/documents.ts";
import type { FuelPrices } from "./services/fuel.ts";
import type { FuelStations } from "./services/stations.ts";
import type { Places } from "./services/places.ts";
import type { WidgetUpdates } from "./services/widgets.ts";
import type { Geofences } from "./services/geofences.ts";
import type { Push } from "./services/push.ts";
import type { Notifier } from "./services/notifier.ts";
import type { PlatformLog } from "./services/platform-log.ts";
import type { Releases } from "./services/releases.ts";

/** Services shared by routes, tracker gateway and jobs */
export interface Context {
	config: Config;
	sql: Sql;
	log: FastifyBaseLogger;
	secrets: DeviceSecrets;
	oidc: OidcClient;
	sessions: Sessions;
	hub: Hub;
	commands: Commands;
	firmware: Firmware;
	notifier: Notifier;
	alarms: Alarms;
	push: Push;
	geofences: Geofences;
	fuel: FuelPrices;
	stations: FuelStations;
	places: Places;
	documents: Documents;
	widgets: WidgetUpdates;
	releases: Releases;
	cells: Cells;
	platformLog: PlatformLog;
}

export async function logAuthEvent (ctx: Context, event: string, data: { userId?: number | null; email?: string; ip?: string; userAgent?: string }): Promise<void> {
	await ctx.sql`
		INSERT INTO auth_events (user_id, email, event, ip, user_agent)
		VALUES (${data.userId ?? null}, ${data.email ?? null}, ${event}, ${data.ip ?? null}, ${(data.userAgent ?? "").slice(0, 300)})`;
}
