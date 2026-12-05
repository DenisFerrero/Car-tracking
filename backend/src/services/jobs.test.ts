import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Context } from "../context.ts";
import { waitForDatabase } from "../db.ts";
import type { Sql } from "../db.ts";
import { exclusive, resetDailyJobs, runJobs } from "../server.ts";
import { Harness, SKIP } from "../test/harness.ts";
import { IMAGES_KEPT } from "./firmware.ts";

// Periodic jobs: each step on its own, runs that never overlap, the cleanup of the old
// firmware images; the wait for the database at startup

describe("periodic jobs", () => {
	test("a run still going: the next tick is skipped", async () => {
		let release!: () => void;
		let runs = 0;
		const run = exclusive(() => {
			runs += 1;
			return new Promise<void>(resolve => release = resolve);
		});
		const first = run();
		assert.equal(await run(), false);
		release();
		assert.equal(await first, true);
		assert.equal(runs, 1);
		// Free again, also after a failure
		const failing = exclusive(async () => {
			throw new Error("broken");
		});
		await assert.rejects(failing(), /broken/);
		await assert.rejects(failing(), /broken/);
	});

	describe("on the database", { skip: SKIP }, () => {
		let h: Harness;

		before(async () => {
			h = await Harness.start();
		});
		after(async () => {
			await h?.close();
		});

		test("a failing step is logged, the next ones run", async () => {
			const user = await h.onboard("anna@example.com", "Anna");
			const [phone] = await h.sql<{ id: number }[]>`
				INSERT INTO devices (kind, name, model, paused_until) VALUES ('phone', 'Phone', 'phone', now() - interval '1 hour') RETURNING id`;
			await h.sql`INSERT INTO notifications (user_id, kind, created_at) VALUES (${user.id}, 'offline', now() - interval '2 years')`;
			const broken: Context = { ...h.server.ctx, fuel: { refreshIfStale: async () => { throw new Error("broken"); } } as unknown as Context["fuel"] };
			resetDailyJobs();
			assert.deepEqual(await runJobs(broken), ["fuel"]);
			const [device] = await h.sql<{ paused_until: Date | null }[]>`SELECT paused_until FROM devices WHERE id = ${phone!.id}`;
			assert.equal(device!.paused_until, null);
			assert.equal((await h.sql`SELECT 1 FROM notifications WHERE user_id = ${user.id}`).length, 0);
			assert.deepEqual(await runJobs(h.server.ctx), []);
		});

		test("old firmware images removed, the newest of each variant and those being installed kept", async () => {
			const firmware = h.server.ctx.firmware;
			const image = () => {
				const data = crypto.randomBytes(300);
				data[0] = 0xe9;
				return data;
			};
			const ids: Record<string, number> = {};
			for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.10.0", "2.0.0"]) ids[version] = (await firmware.upload(image(), version, "default")).id;
			await firmware.upload(image(), "0.9.0", "lilygo");
			// An update in progress to an old image: kept until it's done
			const [tracker] = await h.sql<{ id: number }[]>`INSERT INTO devices (imei, name) VALUES ('860000000000077', 'T') RETURNING id`;
			await h.sql`INSERT INTO firmware_updates (device_id, firmware_id) VALUES (${tracker!.id}, ${ids["1.0.0"]!})`;

			assert.equal(await firmware.prune(), 1);
			const left = await h.sql<{ version: string; variant: string }[]>`SELECT version, variant FROM firmware_images ORDER BY variant, id`;
			assert.deepEqual(left.map(row => `${row.variant} ${row.version}`), ["default 1.0.0", "default 1.2.0", "default 1.10.0", "default 2.0.0", "lilygo 0.9.0"]);
			assert.equal(IMAGES_KEPT, 3);
			await h.sql`UPDATE firmware_updates SET finished_at = now(), status = 'done'`;
			assert.equal(await firmware.prune(), 1);
			assert.equal(await firmware.prune(), 0);
		});

		test("startup: the database is waited for, then the last error", async () => {
			await waitForDatabase(h.sql, () => assert.fail("reachable"));
			// Refused twice, then there
			let attempts = 0;
			const starting = (async () => {
				attempts += 1;
				if (attempts <= 2) throw Object.assign(new Error("starting up"), { code: "57P03" });
				return [];
			}) as unknown as Sql;
			const delays: number[] = [];
			await waitForDatabase(starting, (_error, delay) => delays.push(delay), 10e3, 10);
			assert.deepEqual(delays, [10, 20]);
			// Never there: the last error after the wait
			const missing = (async () => {
				throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
			}) as unknown as Sql;
			delays.length = 0;
			await assert.rejects(waitForDatabase(missing, (_error, delay) => delays.push(delay), 100, 20), { code: "ECONNREFUSED" });
			assert.deepEqual(delays.slice(0, 2), [20, 40]);
			assert.ok(delays.length <= 3);
		});
	});
});
