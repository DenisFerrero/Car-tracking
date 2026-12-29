import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyBaseLogger } from "fastify";
import pino from "pino";
import { Documents, MAX_FILE_BYTES, MAX_USER_BYTES, REMOVED_DAYS, sniff } from "../services/documents.ts";
import { Harness, MASTER_KEY } from "../test/harness.ts";
import type { User } from "../test/harness.ts";
import { DETAILS_HEADER } from "./documents.ts";

// Documents of a vehicle: encrypted files, only for the owner, types from the content, space per
// user, links and deadlines, removed files kept for a while, folder missing

const PDF = Buffer.from("%PDF-1.7\nlibretto di circolazione\n%%EOF");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const log = pino({ level: "silent" }) as FastifyBaseLogger;

test("types from the content, never from the name", () => {
	assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
	assert.equal(sniff(PNG), "image/png");
	assert.equal(sniff(Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ", "latin1")), "image/webp");
	assert.equal(sniff(PDF), "application/pdf");
	for (const other of ["", "RIFF\x00\x00\x00\x00WAVE", "<html><script>", "<svg xmlns=", "GIF89a", " %PDF-1.7", "\xff\xd8"]) assert.equal(sniff(Buffer.from(other, "latin1")), null, other);
});

describe("documents", { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL not set" }, () => {
	let h: Harness;
	let dir: string;
	let anna: User;
	let bruno: User;
	let vehicle: number;

	const upload = async (user: User, details: object | string | null, data: Buffer = PDF, device = vehicle, type = "application/octet-stream") => {
		const response = await fetch(`${h.base}/api/devices/${device}/documents`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${user.token}`, "content-type": type,
				...details === null ? {} : { [DETAILS_HEADER]: typeof details === "string" ? details : encodeURIComponent(JSON.stringify(details)) }
			},
			body: new Uint8Array(data)
		});
		return { status: response.status, body: await response.json() as any };
	};
	const file = async (user: User, id: number) => {
		const response = await fetch(`${h.base}/api/documents/${id}/file`, { headers: { authorization: `Bearer ${user.token}` } });
		return { status: response.status, headers: response.headers, data: Buffer.from(await response.arrayBuffer()) };
	};
	const files = async () => (await fs.readdir(dir)).filter(name => name !== "removed");

	before(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "ct-documents-"));
		h = await Harness.start({ DOCUMENTS_DIR: dir });
		anna = await h.onboard("anna@example.com", "Anna");
		bruno = await h.onboard("bruno@example.com", "Bruno");
		vehicle = (await h.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Punto" } })).body.id;
	});
	after(async () => {
		await h?.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("uploaded encrypted, listed, downloaded, changed, removed", async () => {
		assert.equal((await h.api("GET", "/api/config")).body.documents, true);
		const added = await upload(anna, { kind: "registration", title: "Libretto à 100% \"nuovo\"" });
		assert.equal(added.status, 200, JSON.stringify(added.body));
		const [item] = added.body.documents;
		assert.deepEqual([item.kind, item.mime, item.bytes, item.remind, added.body.usedBytes, added.body.maxBytes],
			["registration", "application/pdf", PDF.length, false, PDF.length, MAX_USER_BYTES]);
		// Nothing of the content nor of the key in the answer or on the disk
		assert.ok(!("file" in item) && !("wrappedKey" in item));
		const [stored] = await files();
		const sealed = await fs.readFile(path.join(dir, stored!));
		assert.ok(!sealed.includes("libretto") && sealed.length > PDF.length);

		const got = await file(anna, item.id);
		assert.deepEqual(got.data, PDF);
		assert.deepEqual(["content-type", "cache-control", "x-content-type-options"].map(name => got.headers.get(name)),
			["application/pdf", "private, no-store", "nosniff"]);
		assert.match(got.headers.get("content-disposition")!, /^attachment; filename="Libretto%20.*\.pdf"$/);
		assert.match(got.headers.get("content-security-policy")!, /sandbox/);

		const changed = (await h.api("PATCH", `/api/documents/${item.id}`, { token: anna.token, body: { title: "", kind: "other", note: "Copia" } })).body.documents[0];
		assert.deepEqual([changed.title, changed.kind, changed.note], ["", "other", "Copia"]);
		assert.match((await file(anna, item.id)).headers.get("content-disposition")!, /"Document\.pdf"/);

		// In the export of the personal data, without the file
		const copy = (await h.api("GET", "/api/account/export", { token: anna.token })).body.documents;
		assert.deepEqual([copy.length, copy[0].note, "wrapped_key" in copy[0]], [1, "Copia", false]);

		const removed = await h.api("DELETE", `/api/documents/${item.id}`, { token: anna.token });
		assert.deepEqual([removed.body.documents, removed.body.usedBytes], [[], 0]);
		assert.equal((await file(anna, item.id)).status, 404);
	});

	test("refused: other users, types, details, sizes, space", async () => {
		const id = (await upload(anna, { kind: "receipt" }, PNG)).body.documents[0].id;
		assert.equal((await upload(bruno, { kind: "receipt" })).status, 404);
		assert.equal((await file(bruno, id)).status, 404);
		for (const [method, url] of [["GET", `/api/devices/${vehicle}/documents`], ["PATCH", `/api/documents/${id}`], ["DELETE", `/api/documents/${id}`]] as const) {
			assert.equal((await h.api(method, url, { token: bruno.token, ...method === "PATCH" ? { body: {} } : {} })).status, 404, url);
			assert.equal((await h.api(method, url)).status, 401);
		}
		// Not even who sees the car
		await h.befriend(anna, bruno);
		await h.sql`INSERT INTO device_users (device_id, user_id, role) VALUES (${vehicle}, ${bruno.id}, 'viewer')`;
		assert.notEqual((await file(bruno, id)).status, 200);
		assert.notEqual((await h.api("GET", `/api/devices/${vehicle}/documents`, { token: bruno.token })).status, 200);

		const before = (await files()).length;
		assert.equal((await upload(anna, { kind: "other" }, Buffer.from("<html>"))).body.error, "document_type");
		assert.equal((await upload(anna, { kind: "other" }, Buffer.alloc(0))).body.error, "document_type");
		assert.equal((await upload(anna, null)).body.error, "document_details");
		assert.equal((await upload(anna, "%")).body.error, "document_details");
		assert.equal((await upload(anna, { kind: "passport" })).status, 400);
		assert.equal((await upload(anna, { kind: "other", more: 1 })).status, 400);
		assert.equal((await upload(anna, { kind: "other", expiresOn: "2027-13-01" })).status, 400);
		assert.equal((await upload(anna, { kind: "other", expenseId: 999999 })).status, 404);
		assert.equal((await upload(anna, { kind: "other", expenseId: 1, refuelId: 1 })).body.error, "document_links");
		assert.equal((await upload(anna, { kind: "other", remind: true })).body.error, "document_expiry");
		// Refused from its length, before a byte of it
		const tooBig = await new Promise<number>((resolve, reject) => {
			const request = http.request(`${h.base}/api/devices/${vehicle}/documents`, { method: "POST", headers: {
				authorization: `Bearer ${anna.token}`, "content-type": "application/octet-stream", "content-length": MAX_FILE_BYTES + 1 } }, response => {
				resolve(response.statusCode!);
				request.destroy();
			});
			request.on("error", reject);
			request.flushHeaders();
		});
		assert.equal(tooBig, 413);
		// The parser of the files stays on its route
		assert.equal((await fetch(`${h.base}/api/devices/${vehicle}/expenses`, { method: "POST",
			headers: { authorization: `Bearer ${anna.token}`, "content-type": "application/octet-stream" }, body: "x" })).status, 415);
		// The uploads sent together can't pass the limit either
		await h.sql`UPDATE documents SET bytes = ${MAX_USER_BYTES - PDF.length} WHERE id = ${id}`;
		const together = await Promise.all([upload(anna, { kind: "other" }), upload(anna, { kind: "other" }), upload(anna, { kind: "other" })]);
		assert.deepEqual(together.map(item => item.status).sort(), [200, 400, 400]);
		assert.equal((await upload(anna, { kind: "other" })).body.error, "documents_full");
		// Nothing left behind by what was refused
		assert.equal((await files()).length, before + 1);
		await h.sql`DELETE FROM documents`;
	});

	test("receipts of an expense, a refuel, a deadline done; the expiry among the deadlines", async () => {
		const token = anna.token;
		const expense = (await h.api("POST", `/api/devices/${vehicle}/expenses`, { token, body: { category: "tyres", amount: 300 } })).body.expenses[0].id;
		const refuel = (await h.api("POST", `/api/devices/${vehicle}/refuels`, { token, body: { litres: 30 } })).body.refuels[0].id;
		const [log] = await h.sql<{ id: number }[]>`INSERT INTO maintenance_log (device_id, kind, title, done_on) VALUES (${vehicle}, 'service', '', '2026-01-01') RETURNING id`;
		await upload(anna, { kind: "receipt", expenseId: expense });
		await upload(anna, { kind: "receipt", refuelId: refuel });
		const [last] = (await upload(anna, { kind: "receipt", maintenanceLogId: log!.id })).body.documents;
		assert.equal(last.maintenanceLogId, log!.id);
		// Of another vehicle: not found
		const other = (await h.api("POST", "/api/vehicles", { token, body: { name: "Panda" } })).body.id;
		assert.equal((await upload(anna, { kind: "receipt", expenseId: expense }, PDF, other)).status, 404);
		assert.equal((await h.api("PATCH", `/api/documents/${last.id}`, { token, body: { refuelId: refuel } })).body.error, "document_links");
		// The expense deleted, its receipt stays
		await h.api("DELETE", `/api/expenses/${expense}`, { token });
		const list = (await h.api("GET", `/api/devices/${vehicle}/documents`, { token })).body.documents;
		assert.deepEqual([list.length, list.filter((item: { expenseId: number | null }) => item.expenseId !== null).length], [3, 0]);

		const deadlines = async () => (await h.api("GET", `/api/devices/${vehicle}/maintenance`, { token })).body.items
			.map((item: { kind: string; title: string; dueDate: string }) => [item.kind, item.title, item.dueDate]);
		const policy = (await upload(anna, { kind: "insurance", title: "Polizza", expiresOn: "2027-05-01", remind: true })).body.documents[0];
		assert.equal(policy.remind, true);
		assert.deepEqual(await deadlines(), [["insurance", "Polizza", "2027-05-01"]]);
		const patch = (body: object) => h.api("PATCH", `/api/documents/${policy.id}`, { token, body });
		await patch({ expiresOn: "2028-05-01" });
		assert.deepEqual(await deadlines(), [["insurance", "Polizza", "2028-05-01"]]);
		assert.equal((await patch({ expiresOn: null })).body.documents[0].remind, false);
		assert.deepEqual(await deadlines(), []);
		assert.equal((await patch({ remind: true })).body.error, "document_expiry");
		await patch({ expiresOn: "2028-06-01", remind: true, kind: "registration", title: "" });
		assert.deepEqual(await deadlines(), [["other", "Registration", "2028-06-01"]]);
		// Turned off: the deadline goes; the document deleted leaves it
		await patch({ remind: false });
		assert.deepEqual(await deadlines(), []);
		await patch({ remind: true });
		await h.api("DELETE", `/api/documents/${policy.id}`, { token });
		assert.equal((await deadlines()).length, 1);

		await h.sql`INSERT INTO maintenance (device_id, kind, title, due_date) SELECT ${vehicle}, 'other', 'x', '2027-01-01' FROM generate_series(1, 30)`;
		assert.equal((await upload(anna, { kind: "tax", expiresOn: "2027-05-01", remind: true })).body.error, "too_many_deadlines");
		await h.sql`DELETE FROM maintenance`;
		await h.sql`DELETE FROM documents`;
	});

	test("altered, swapped and missing files don't open", async () => {
		const first = (await upload(anna, { kind: "other" })).body.documents[0].id;
		const second = (await upload(anna, { kind: "other" }, PNG)).body.documents[0].id;
		const rows = await h.sql<{ id: number; file: string }[]>`SELECT id, file FROM documents ORDER BY id`;
		const [a, b] = rows.map(row => path.join(dir, row.file)) as [string, string];
		const content = await fs.readFile(a);
		await fs.copyFile(b, a);
		const lost = await fetch(`${h.base}/api/documents/${first}/file`, { headers: { authorization: `Bearer ${anna.token}` } });
		assert.deepEqual([lost.status, (await lost.json() as { error: string }).error], [410, "document_lost"]);
		content[content.length - 20]! ^= 1;
		await fs.writeFile(a, content);
		assert.equal((await file(anna, first)).status, 410);
		await fs.writeFile(a, "x");
		assert.equal((await file(anna, first)).status, 410);
		await fs.rm(a);
		assert.equal((await file(anna, first)).status, 410);
		assert.deepEqual((await file(anna, second)).data, PNG);
		await h.sql`DELETE FROM documents WHERE id = ${first}`;
	});

	test("files without a document: set aside, back with a restored database, deleted after the days", async () => {
		const { documents } = h.server.ctx;
		const id = (await upload(anna, { kind: "other", title: "Restored" })).body.documents[0].id;
		const [row] = await h.sql`SELECT * FROM documents WHERE id = ${id}`;
		const name = row!.file as string;
		await h.sql`DELETE FROM documents WHERE id = ${id}`;
		const removed = path.join(dir, "removed", name);
		const exists = (file: string) => fs.stat(file).then(() => true, () => false);
		const later = Date.now() + 2 * 3600e3;

		// Just written: its row may be on the way
		await documents.tidy(h.sql);
		assert.ok(await exists(path.join(dir, name)));
		// Not files of the documents: never touched; an upload cut in the middle: deleted
		await fs.writeFile(path.join(dir, "README"), "");
		await fs.writeFile(path.join(dir, "removed", "README"), "");
		const cut = "00000000-0000-4000-8000-000000000000.tmp";
		await fs.writeFile(path.join(dir, cut), "");
		await documents.tidy(h.sql, later);
		assert.ok(await exists(removed) && !await exists(path.join(dir, name)) && !await exists(path.join(dir, cut)) && await exists(path.join(dir, "README")));
		await fs.rm(path.join(dir, "README"));

		// The database of before restored: readable at once, back in place at the next run
		await h.sql`INSERT INTO documents ${h.sql(row!)}`;
		assert.deepEqual((await file(anna, id)).data, PDF);
		await documents.tidy(h.sql, later);
		assert.ok(await exists(path.join(dir, name)) && !await exists(removed));

		await h.api("DELETE", `/api/devices/${vehicle}`, { token: anna.token });
		assert.equal((await h.sql`SELECT 1 FROM documents`).length, 0);
		const again = later + 2 * 3600e3;
		await documents.tidy(h.sql, again);
		await documents.tidy(h.sql, again + (REMOVED_DAYS - 1) * 86400e3);
		assert.ok(await exists(removed));
		await documents.tidy(h.sql, again + (REMOVED_DAYS + 1) * 86400e3);
		assert.ok(!await exists(removed));
	});

	test("without a folder, or with one that can't be written, documents are off", async () => {
		const blocked = path.join(dir, "file");
		await fs.writeFile(blocked, "");
		const broken = new Documents(log, blocked, MASTER_KEY);
		await broken.start();
		assert.equal(broken.enabled, false);
		await broken.tidy(h.sql);
		await assert.rejects(new Documents(log, path.join(dir, "missing"), MASTER_KEY).write(PDF), { code: "ENOENT" });

		const off = await Harness.start({}, false);
		try {
			assert.equal((await off.api("GET", "/api/config")).body.documents, false);
			const car = (await off.api("POST", "/api/vehicles", { token: anna.token, body: { name: "Uno" } })).body.id;
			assert.equal((await off.api("GET", `/api/devices/${car}/documents`, { token: anna.token })).status, 404);
			assert.equal((await off.api("DELETE", "/api/documents/1", { token: anna.token })).status, 404);
		} finally {
			await off.close();
		}
	});
});
