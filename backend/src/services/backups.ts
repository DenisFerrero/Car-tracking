import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

// State of the backups of the database, made by homelab-edge (its service database-backup,
// one folder per database mounted read-only here): shown to the administrator, so that a
// backup that stopped working doesn't go unnoticed. homelab-edge writes there
//   last-backup.json  {"time","ok","error","file","bytes"}: last nightly dump, read again
//                     in full before counting as good
//   last-check.json   {"time","ok","error"}: last integrity check of the database (pg_amcheck,
//                     weekly)
// The dumps themselves stay unreadable to the backend; the restore is done in homelab-edge.

/** A good dump at least once a day, with some margin */
const STALE_MS = 26 * 3600e3;
/** An integrity check every week, with some margin */
const CHECK_STALE_MS = 9 * 86400e3;

const time = z.iso.datetime({ offset: true }).transform(value => new Date(value));
const error = z.string().max(2000).nullable();
const backupSchema = z.object({
	time,
	ok: z.boolean(),
	error,
	file: z.string().max(300).nullable(),
	bytes: z.number().int().min(0).nullable()
});
const checkSchema = z.object({ time, ok: z.boolean(), error });
export type LastBackup = z.output<typeof backupSchema>;
export type LastCheck = z.output<typeof checkSchema>;

export interface BackupState {
	configured: boolean;
	/** Last nightly dump, null when never done (or unreadable) */
	lastBackup: LastBackup | null;
	/** No dump, the last one failed or it is older than 26 hours */
	stale: boolean;
	/** Last integrity check, null when never done (or unreadable) */
	check: LastCheck | null;
	/** The last integrity check failed or is older than 9 days */
	checkStale: boolean;
}

async function read<T> (file: string, schema: z.ZodType<T>): Promise<T | null> {
	try {
		const parsed = schema.safeParse(JSON.parse(await fs.readFile(file, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export async function backupState (dir: string, now = Date.now()): Promise<BackupState> {
	if (!dir) return { configured: false, lastBackup: null, stale: true, check: null, checkStale: false };
	const lastBackup = await read(path.join(dir, "last-backup.json"), backupSchema);
	const check = await read(path.join(dir, "last-check.json"), checkSchema);
	return {
		configured: true,
		lastBackup,
		stale: !lastBackup?.ok || now - lastBackup.time.getTime() > STALE_MS,
		check,
		checkStale: check !== null && (!check.ok || now - check.time.getTime() > CHECK_STALE_MS)
	};
}
