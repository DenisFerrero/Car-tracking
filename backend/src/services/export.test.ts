import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Harness, SKIP } from "../test/harness.ts";
import type { User } from "../test/harness.ts";
import { positionPages, textStream } from "./export.ts";

// Exports read a page at a time: every point once, in order, also with times finer than the
// milliseconds of JavaScript; the files of the API the same as before

describe("exports in pages", { skip: SKIP }, () => {
	let h: Harness;
	let anna: User;
	let deviceId: number;

	before(async () => {
		h = await Harness.start();
		anna = await h.onboard("anna@example.com", "Anna");
		const [device] = await h.sql<{ id: number }[]>`
			INSERT INTO devices (kind, name, model, registered_at) VALUES ('vehicle', 'Panda', 'car', now()) RETURNING id`;
		deviceId = device!.id;
		await h.sql`INSERT INTO device_users (device_id, user_id, role) VALUES (${deviceId}, ${anna.id}, 'owner')`;
		// 23 points a microsecond apart, then a trip of 31 minutes
		await h.sql`
			INSERT INTO positions (time, device_id, lat, lon, speed, status)
			SELECT now() - interval '2 hours' + n * interval '1 microsecond', ${deviceId}, 45, 9, 0, 1 FROM generate_series(1, 23) n`;
		await h.sql`
			INSERT INTO positions (time, device_id, lat, lon, speed, status)
			SELECT now() - interval '1 hour' + n * interval '1 minute', ${deviceId}, 45 + n * 0.005, 9, CASE WHEN n = 30 THEN 0 ELSE 33 END,
				CASE WHEN n = 30 THEN 1 ELSE 0 END
			FROM generate_series(0, 30) n`;
	});
	after(async () => {
		await h?.close();
	});

	const all = async (range: Parameters<typeof positionPages>[3], pageRows: number) => {
		const pages: string[][] = [];
		for await (const page of positionPages<{ time: Date; at: string }>(h.sql, deviceId, h.sql`time, time::text AS at`, range, pageRows)) {
			pages.push(page.map(row => row.at));
		}
		return pages;
	};

	test("every point once and in order, the bounds included", async () => {
		const pages = await all({ from: null, to: null }, 5);
		assert.deepEqual(pages.map(page => page.length), [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 4]);
		const times = pages.flat();
		assert.equal(new Set(times).size, 54);
		const [first, last] = await h.sql<{ at: string }[]>`
			SELECT time::text AS at FROM positions WHERE device_id = ${deviceId} AND time = (SELECT min(time) FROM positions WHERE device_id = ${deviceId})
			UNION ALL SELECT max(time)::text FROM positions WHERE device_id = ${deviceId}`;
		assert.equal(times[0], first!.at);
		assert.equal(times.at(-1), last!.at);
		// From the third point to the last of the first group, as text of the database
		const some = (await all({ from: times[2]!, to: times[22]!, long: true }, 7)).flat();
		assert.deepEqual(some, times.slice(2, 23));
		// Exactly a page: an empty query closes it
		assert.deepEqual((await all({ from: times[2]!, to: times[6]!, long: true }, 5)).map(page => page.length), [5]);
		assert.deepEqual(await all({ from: new Date(Date.now() + 3600e3), to: null }, 5), []);
	});

	test("the files of the API, read in pages", async () => {
		const range = `from=${new Date(Date.now() - 3 * 3600e3).toISOString()}&to=${new Date().toISOString()}`;
		const csv = await h.api("GET", `/api/devices/${deviceId}/export?${range}&format=csv`, { token: anna.token });
		assert.equal(csv.status, 200);
		const lines = (csv.body as string).trim().split("\r\n");
		assert.equal(lines.length, 55);
		assert.match(lines[24]!, /,1$/);
		assert.match(lines[1]!, /,$/);
		const gpx = await h.api("GET", `/api/devices/${deviceId}/export?${range}&format=gpx`, { token: anna.token });
		assert.equal((gpx.body as string).match(/<trkpt /g)!.length, 31);
		assert.match(gpx.body as string, /<\/trkseg>\n<\/trk>\n<\/gpx>\n$/);

		const exported = await h.api("GET", "/api/account/export", { token: anna.token });
		assert.match(exported.headers.get("content-type")!, /^application\/json/);
		assert.equal(exported.body.positions.length, 54);
		assert.equal(exported.body.positions[0].deviceId, deviceId);
		assert.equal(exported.body.positions[0].cursor, undefined);
		assert.equal(exported.body.profile.email, "anna@example.com");
	});

	test("text stream: empty chunks skipped", async () => {
		const chunks: string[] = [];
		for await (const chunk of textStream((async function * () {
			yield "a";
			yield "";
			yield "è";
		})())) chunks.push(chunk.toString("utf8"));
		assert.deepEqual(chunks, ["a", "è"]);
	});
});
