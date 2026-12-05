import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import zlib from "node:zlib";
import pino from "pino";
import type { ISql } from "postgres";
import type { FastifyBaseLogger } from "fastify";
import { allowLongStatements, connect, limiter, MAINTENANCE_TIMEOUT_MS, migrate, POOL_SIZE, QUERY_CONCURRENCY, withLongStatements } from "./db.ts";
import type { Sql } from "./db.ts";
import { runJobs } from "./server.ts";
import { releaseDevice } from "./services/accounts.ts";
import { Cells } from "./services/cells.ts";
import { updateDailyStats } from "./services/daily.ts";
import { DATABASE_URL, Harness, SKIP, sleep } from "./test/harness.ts";
import type { User } from "./test/harness.ts";

test("limiter: at most the limit of works at a time, in order, a failure frees its place", async () => {
	// The heavy requests leave connections of the pool to the trackers and the health check
	assert.ok(QUERY_CONCURRENCY <= POOL_SIZE - 5);
	const run = limiter(2);
	let active = 0;
	let most = 0;
	const started: number[] = [];
	const work = (index: number) => run(async () => {
		started.push(index);
		active += 1;
		most = Math.max(most, active);
		await sleep(10);
		active -= 1;
		if (index === 1) throw new Error("failed");
		return index;
	});
	const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => work(index)));
	assert.equal(most, 2);
	assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
	assert.deepEqual(results.map(item => item.status === "fulfilled" ? item.value : "failed"), [0, "failed", 2, 3, 4, 5]);
	// All the places free again
	assert.equal(await limiter()(async () => "default"), "default");
	assert.deepEqual(await Promise.all([run(async () => 7), run(async () => 8), run(async () => 9)]), [7, 8, 9]);
});

// Limits of the sessions of the pool (statement_timeout, lock_timeout,
// idle_in_transaction_session_timeout): applied to every connection, lifted only by the long
// legitimate operations, errors of the requests over them answered 503 / 504 and logged.
// Tight limits here, so that a lock held for a moment by another connection goes beyond them.

const STATEMENT_MS = 1000;
const LOCK_MS = 300;
const IDLE_MS = 1500;
/** Longer than every limit of the sessions of the backend */
const HOLD_MS = 2000;

describe("limits of the database sessions", { skip: SKIP }, () => {
	let h: Harness;
	/** Connections of the tests, without the limits (like the scripts) */
	let other: Sql;
	let user: User;

	before(async () => {
		h = await Harness.start({
			DATABASE_STATEMENT_TIMEOUT_MS: String(STATEMENT_MS),
			DATABASE_LOCK_TIMEOUT_MS: String(LOCK_MS),
			DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: String(IDLE_MS)
		});
		other = connect(DATABASE_URL!);
		user = await h.onboard("anna@example.com", "Anna");
	});
	after(async () => {
		await h?.close();
		await other?.end();
	});

	/** A lock taken by another connection for ms; resolves when it is taken */
	const hold = async (statement: string, ms = HOLD_MS): Promise<{ released: Promise<void> }> => {
		let taken!: () => void;
		const ready = new Promise<void>(resolve => taken = resolve);
		const released = other.begin(async tx => {
			await tx.unsafe(statement);
			taken();
			await sleep(ms);
		}).then(() => undefined);
		await ready;
		return { released };
	};

	const show = async (sql: ISql) => {
		const [row] = await sql.unsafe<{ statement_timeout: string; lock_timeout: string; idle: string }[]>(
			"SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout, " +
			"current_setting('idle_in_transaction_session_timeout') AS idle");
		return [row!.statement_timeout, row!.lock_timeout, row!.idle];
	};
	const SESSION = ["1s", "300ms", "1500ms"];

	/** Every connection of the pool: the ten of them reserved at once */
	const everyConnection = async () => {
		const connections = await Promise.all(Array.from({ length: 10 }, () => h.sql.reserve()));
		try {
			return await Promise.all(connections.map(connection => show(connection)));
		} finally {
			for (const connection of connections) connection.release();
		}
	};

	test("every connection of the pool starts with the limits, the other pools don't", async () => {
		assert.deepEqual(await everyConnection(), Array.from({ length: 10 }, () => SESSION));
		assert.deepEqual(await show(other), ["0", "0", "0"]);
	});

	test("a statement over the limit is canceled, a long operation lifts the limits in its transaction", async () => {
		await assert.rejects(h.sql`SELECT pg_sleep(1.5)`, { code: "57014" });

		await h.sql.begin(async tx => {
			await allowLongStatements(tx, MAINTENANCE_TIMEOUT_MS);
			assert.deepEqual(await show(tx), ["10min", "0", "1500ms"]);
			await tx`SELECT pg_sleep(1.5)`;
		});
		// Statements that can't run in a transaction: a connection of its own, lock_timeout kept
		await withLongStatements(h.sql, 5000, async connection => {
			assert.deepEqual(await show(connection), ["5s", "300ms", "1500ms"]);
			await connection`SELECT pg_sleep(1.5)`;
		});
		// Back to the pool with the limits of the session, also after an error
		await assert.rejects(withLongStatements(h.sql, 5000, connection => connection`SELECT 1/0`), { code: "22012" });
		assert.deepEqual(await everyConnection(), Array.from({ length: 10 }, () => SESSION));
	});

	test("a transaction left idle is closed by the database", async () => {
		await assert.rejects(h.sql.begin(async tx => {
			await tx`SELECT 1`;
			await sleep(IDLE_MS + 1000);
			await tx`SELECT 1`;
		}), (error: { code?: string }) => error.code === "25P03" || error.code === "CONNECTION_CLOSED");
		// The pool opens a new connection
		assert.deepEqual(await show(h.sql), SESSION);
	});

	test("a request waiting for a lock answers 503, then in the platform log", async () => {
		await h.sql`TRUNCATE platform_log`;
		const { released } = await hold("LOCK TABLE devices IN ACCESS EXCLUSIVE MODE");
		const response = await h.api("GET", "/api/devices", { token: user.token });
		assert.equal(response.status, 503);
		assert.deepEqual(response.body, { error: "unavailable", message: "Service temporarily unavailable" });
		assert.equal(response.headers.get("retry-after"), "10");
		await released;
		assert.equal((await h.api("GET", "/api/devices", { token: user.token })).status, 200);

		await h.server.ctx.platformLog.flush();
		const [entry] = await h.sql<{ source: string; message: string; details: { code: string; status: number } }[]>`
			SELECT source, message, details FROM platform_log WHERE kind = 'error' AND message = 'GET /api/devices'`;
		assert.deepEqual([entry!.source, entry!.message, entry!.details.code, entry!.details.status], ["http", "GET /api/devices", "55P03", 503]);
	});

	test("a request over statement_timeout answers 504, then in the platform log", async () => {
		// Without lock_timeout the wait for the lock goes on until statement_timeout
		const slow = await Harness.start({ DATABASE_STATEMENT_TIMEOUT_MS: String(STATEMENT_MS), DATABASE_LOCK_TIMEOUT_MS: "0" }, false);
		try {
			await slow.sql`TRUNCATE platform_log`;
			const { released } = await hold("LOCK TABLE devices IN ACCESS EXCLUSIVE MODE");
			const response = await slow.api("GET", "/api/devices", { token: user.token });
			assert.equal(response.status, 504);
			assert.deepEqual(response.body, { error: "timeout", message: "The request took too long" });
			await released;

			await slow.server.ctx.platformLog.flush();
			const [entry] = await slow.sql<{ source: string; message: string; details: { code: string; status: number } }[]>`
				SELECT source, message, details FROM platform_log WHERE kind = 'error' AND message = 'GET /api/devices'`;
			assert.deepEqual([entry!.source, entry!.message, entry!.details.code, entry!.details.status], ["http", "GET /api/devices", "57014", 504]);
		} finally {
			await slow.close();
		}
	});

	// The long operations wait for a lock held longer than every limit of the session, and finish

	test("migrations: another instance starting waits for the advisory lock", async () => {
		const { released } = await hold("SELECT pg_advisory_xact_lock(727274)");
		const start = Date.now();
		await migrate(h.sql, () => {});
		assert.ok(Date.now() - start >= HOLD_MS - 200);
		await released;
	});

	const phone = async () => {
		const [device] = await h.sql<{ id: number }[]>`
			INSERT INTO devices (kind, name, color, model) VALUES ('phone', 'Phone', '#FFFFFF', 'phone') RETURNING id`;
		await h.sql`INSERT INTO device_users (device_id, user_id, role) VALUES (${device!.id}, ${user.id}, 'owner')`;
		await h.sql`INSERT INTO positions (time, device_id, lat, lon, status) VALUES (now() - interval '60 days', ${device!.id}, 45, 9, 1)`;
		return device!.id;
	};

	test("removal of a device with its history", async () => {
		const id = await phone();
		const { released } = await hold("LOCK TABLE traffic IN SHARE MODE");
		assert.deepEqual(await releaseDevice(h.sql, id, "phone"), [user.id]);
		await released;
		assert.equal((await h.sql`SELECT 1 FROM devices WHERE id = ${id}`).length, 0);
	});

	test("jobs: the positions of the phones past their retention, the summaries of the days", async () => {
		const id = await phone();
		const { released } = await hold("LOCK TABLE positions IN SHARE MODE");
		await runJobs(h.server.ctx);
		await released;
		assert.equal((await h.sql`SELECT 1 FROM positions WHERE device_id = ${id}`).length, 0);

		await h.sql`UPDATE devices SET registered_at = now() WHERE id = ${id}`;
		await h.sql`INSERT INTO positions (time, device_id, lat, lon, status) VALUES (now() - interval '3 days', ${id}, 45, 9, 1)`;
		const lock = await hold("LOCK TABLE positions IN ACCESS EXCLUSIVE MODE");
		await updateDailyStats(h.server.ctx);
		await lock.released;
		assert.ok((await h.sql`SELECT 1 FROM daily_stats WHERE device_id = ${id}`).length > 0);
	});

	test("copy of the personal data", async () => {
		const { released } = await hold("LOCK TABLE positions IN ACCESS EXCLUSIVE MODE");
		const response = await h.api("GET", "/api/account/export", { token: user.token });
		await released;
		assert.equal(response.status, 200, JSON.stringify(response.body));
		assert.equal(response.body.profile.email, "anna@example.com");
	});

	describe("OpenCelliD", () => {
		let server: http.Server;
		let base: string;
		const warnings: string[] = [];
		const log = pino({ level: "warn" }, { write: (line: string) => warnings.push(JSON.parse(line).msg) }) as FastifyBaseLogger;
		const csv = zlib.gzipSync([
			"radio,mcc,net,area,cell,unit,lon,lat,range,samples,changeable,created,updated,averageSignal",
			"LTE,222,1,16001,123456789,0,9.19,45.46,1200,40,1,1600000000,1700000000,0"
		].join("\n"));

		before(async () => {
			// The file arrives slowly: the COPY lasts longer than statement_timeout
			server = http.createServer((_request, response) => {
				response.writeHead(200, { "content-type": "application/octet-stream" });
				response.write(csv.subarray(0, 10));
				setTimeout(() => response.end(csv.subarray(10)), STATEMENT_MS + 500);
			});
			await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		});
		after(() => server?.close());

		const filenode = async () => (await h.sql<{ node: number }[]>`SELECT pg_relation_filenode('opencellid_cells')::int AS node`)[0]!.node;
		const cells = () => new Cells(h.sql, log, "", { token: "secret-token", mcc: ["222"], refreshDays: 30, autoDays: 0, url: `${base}/ocid/downloads` });

		test("a slow download, then the table compacted", async () => {
			const before = await filenode();
			assert.equal(await cells().refreshIfStale(), 1);
			assert.deepEqual(warnings, []);
			// VACUUM FULL rewrote the table
			assert.notEqual(await filenode(), before);
		});

		test("the compaction gives up on a lock held by a long read, the lookups don't queue behind it", async () => {
			await h.sql`UPDATE opencellid_imports SET imported_at = now() - interval '40 days', attempted_at = now() - interval '2 days'`;
			const before = await filenode();
			// Held through the download and the import, still there for the compaction
			const { released } = await hold("LOCK TABLE opencellid_cells IN ACCESS SHARE MODE", STATEMENT_MS + 4000);
			assert.equal(await cells().refreshIfStale(), 1);
			await released;
			assert.deepEqual(warnings, ["OpenCelliD table not compacted"]);
			assert.equal(await filenode(), before);
		});
	});
});
