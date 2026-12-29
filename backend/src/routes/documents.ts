import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Context } from "../context.ts";
import { lockCount } from "../db.ts";
import type { Sql, Tx } from "../db.ts";
import { ApiError, badRequest, notFound, parse } from "../http/errors.ts";
import { requireVehicle } from "../services/access.ts";
import { EXTENSIONS, MAX_FILE_BYTES, MAX_USER_BYTES, sniff } from "../services/documents.ts";
import type { DocumentMime } from "../services/documents.ts";
import { idParams } from "./devices.ts";
import { MAX_DEADLINES } from "./vehicle.ts";

// Documents and receipts of a vehicle, only for its owner. The upload is the file itself, its
// details in a header: never in the address, that proxies write in their logs.

export const DOCUMENT_KINDS = ["registration", "insurance", "tax", "inspection", "receipt", "other"] as const;
type DocumentKind = typeof DOCUMENT_KINDS[number];

/** Header of the upload: the details as JSON, percent-encoded */
export const DETAILS_HEADER = "x-document";
const UPLOADS_PER_MINUTE = 30;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => !Number.isNaN(Date.parse(value)) && value >= "2000-01-01", "invalid date");
const link = z.number().int().positive().nullable();
const fields = {
	kind: z.enum(DOCUMENT_KINDS),
	title: z.string().trim().max(100),
	note: z.string().trim().max(500),
	expiresOn: day.nullable(),
	expenseId: link,
	refuelId: link,
	maintenanceLogId: link,
	/** The expiry also among the deadlines of the vehicle, with its reminders */
	remind: z.boolean()
};
const details = z.strictObject({
	kind: fields.kind,
	title: fields.title.default(""),
	note: fields.note.default(""),
	expiresOn: fields.expiresOn.default(null),
	expenseId: link.default(null),
	refuelId: link.default(null),
	maintenanceLogId: link.default(null),
	remind: fields.remind.default(false)
});
const changes = z.strictObject(fields).partial();

type Details = z.infer<typeof details>;
interface DocumentRow extends Omit<Details, "remind"> {
	id: number;
	deviceId: number;
	file: string;
	wrappedKey: Buffer;
	mime: DocumentMime;
	deadlineId: number | null;
}

/** Kind of the deadline made from a document; the others are custom, with the title */
const DEADLINE_KIND: Partial<Record<DocumentKind, string>> = { insurance: "insurance", tax: "tax", inspection: "inspection" };
const NAMES: Record<"it" | "en", Record<DocumentKind, string>> = {
	it: { registration: "Libretto", insurance: "Assicurazione", tax: "Bollo", inspection: "Revisione", receipt: "Ricevuta", other: "Documento" },
	en: { registration: "Registration", insurance: "Insurance", tax: "Road tax", inspection: "Inspection", receipt: "Receipt", other: "Document" }
};

function readDetails (header: string | string[] | undefined): Details {
	let value: unknown;
	try {
		value = JSON.parse(decodeURIComponent(String(header)));
	} catch {
		throw badRequest("The details of the document are missing", "document_details");
	}
	return parse(details, value);
}

export function registerDocumentRoutes (app: FastifyInstance, ctx: Context): void {
	const { sql, documents } = ctx;

	const requireEnabled = () => {
		if (!documents.enabled) throw notFound("Documents are off on this server");
	};

	const present = async (deviceId: number, userId: number) => {
		const rows = await sql`
			SELECT id, kind, title, note, to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn", mime, bytes, expense_id AS "expenseId",
				refuel_id AS "refuelId", maintenance_log_id AS "maintenanceLogId", deadline_id IS NOT NULL AS remind, created_at AS "createdAt"
			FROM documents WHERE device_id = ${deviceId} ORDER BY created_at DESC, id DESC`;
		const [vehicle] = await sql<{ plate: string }[]>`SELECT plate FROM devices WHERE id = ${deviceId}`;
		return { documents: rows, plate: vehicle!.plate, usedBytes: await usedBy(sql, userId), maxBytes: MAX_USER_BYTES, maxFileBytes: MAX_FILE_BYTES };
	};

	const usedBy = async (db: Sql, userId: number): Promise<number> => {
		const [row] = await db<{ used: number }[]>`SELECT COALESCE(sum(bytes), 0)::float AS used FROM documents WHERE user_id = ${userId}`;
		return row!.used;
	};

	/** A document of a vehicle of the user, else 404 */
	const load = async (request: { params: unknown; auth: { user: Parameters<typeof requireVehicle>[1] } | null }) => {
		requireEnabled();
		const { id } = parse(idParams, request.params);
		const [row] = await sql<DocumentRow[]>`
			SELECT id, device_id AS "deviceId", kind, title, note, to_char(expires_on, 'YYYY-MM-DD') AS "expiresOn", file, wrapped_key AS "wrappedKey", mime,
				expense_id AS "expenseId", refuel_id AS "refuelId", maintenance_log_id AS "maintenanceLogId", deadline_id AS "deadlineId"
			FROM documents WHERE id = ${id}`;
		if (!row) throw notFound("Document not found");
		await requireVehicle(sql, request.auth!.user, row.deviceId).catch(() => {
			throw notFound("Document not found");
		});
		return row;
	};

	/** One link at most, to something of the same vehicle */
	const checkLinks = async (db: Sql, deviceId: number, item: Pick<Details, "expenseId" | "refuelId" | "maintenanceLogId">) => {
		if ([item.expenseId, item.refuelId, item.maintenanceLogId].filter(id => id !== null).length > 1) throw badRequest("One link at most", "document_links");
		const [found] = await db<{ ok: boolean }[]>`
			SELECT (${item.expenseId}::int IS NULL OR EXISTS (SELECT 1 FROM expenses WHERE id = ${item.expenseId} AND device_id = ${deviceId}))
				AND (${item.refuelId}::int IS NULL OR EXISTS (SELECT 1 FROM refuels WHERE id = ${item.refuelId} AND device_id = ${deviceId}))
				AND (${item.maintenanceLogId}::int IS NULL OR EXISTS (SELECT 1 FROM maintenance_log WHERE id = ${item.maintenanceLogId} AND device_id = ${deviceId})) AS ok`;
		if (!found!.ok) throw notFound("What the document belongs to was not found");
	};

	/** The deadline of an expiry: made, or moved with it */
	const remind = async (tx: Tx, id: number, deviceId: number, locale: string | null, item: Pick<Details, "kind" | "title" | "expiresOn">, deadlineId: number | null) => {
		if (item.expiresOn === null) throw badRequest("An expiry is needed", "document_expiry");
		if (deadlineId !== null) {
			await tx`
				UPDATE maintenance SET due_date = ${item.expiresOn}, notified_stage = 0
				WHERE id = ${deadlineId} AND due_date IS DISTINCT FROM ${item.expiresOn}::date`;
			return;
		}
		await lockCount(tx, deviceId);
		const [count] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM maintenance WHERE device_id = ${deviceId}`;
		if (count!.count >= MAX_DEADLINES) throw badRequest(`At most ${MAX_DEADLINES} deadlines`, "too_many_deadlines");
		const kind = DEADLINE_KIND[item.kind] ?? "other";
		const title = item.title || (kind === "other" ? NAMES[locale === "it" ? "it" : "en"][item.kind] : "");
		await tx`
			WITH made AS (INSERT INTO maintenance (device_id, kind, title, due_date) VALUES (${deviceId}, ${kind}, ${title}, ${item.expiresOn}) RETURNING id)
			UPDATE documents SET deadline_id = made.id FROM made WHERE documents.id = ${id}`;
	};

	app.get("/api/devices/:id/documents", async (request) => {
		requireEnabled();
		const { id } = parse(idParams, request.params);
		await requireVehicle(sql, request.auth!.user, id);
		return present(id, request.auth!.user.id);
	});

	// The only route that takes a file: its parser and its limit stay in this scope
	void app.register(async scope => {
		scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
		scope.post("/api/devices/:id/documents", {
			bodyLimit: MAX_FILE_BYTES,
			config: { rateLimit: { max: UPLOADS_PER_MINUTE, timeWindow: "1 minute" } }
		}, async (request) => {
			requireEnabled();
			const { id } = parse(idParams, request.params);
			const { user } = request.auth!;
			await requireVehicle(sql, user, id);
			const item = readDetails(request.headers[DETAILS_HEADER]);
			if (!Buffer.isBuffer(request.body) || request.body.length === 0) throw badRequest("The file is missing", "document_type");
			const data = request.body;
			const mime = sniff(data);
			if (mime === null) throw badRequest("Only JPEG, PNG, WebP and PDF", "document_type");
			// Before writing it; again with the lock, for the uploads sent together
			const full = () => badRequest("No space left for documents", "documents_full");
			if (await usedBy(sql, user.id) + data.length > MAX_USER_BYTES) throw full();
			const { file, wrappedKey } = await documents.write(data);
			try {
				await sql.begin(async tx => {
					const db = tx as unknown as Sql;
					await tx`SELECT 1 FROM users WHERE id = ${user.id} FOR NO KEY UPDATE`;
					if (await usedBy(db, user.id) + data.length > MAX_USER_BYTES) throw full();
					await checkLinks(db, id, item);
					const [row] = await tx<{ id: number }[]>`
						INSERT INTO documents (device_id, user_id, kind, title, note, expires_on, file, wrapped_key, mime, bytes, expense_id, refuel_id, maintenance_log_id)
						VALUES (${id}, ${user.id}, ${item.kind}, ${item.title}, ${item.note}, ${item.expiresOn}, ${file}, ${wrappedKey}, ${mime}, ${data.length},
							${item.expenseId}, ${item.refuelId}, ${item.maintenanceLogId})
						RETURNING id`;
					if (item.remind) await remind(tx, row!.id, id, user.locale, item, null);
				});
			} catch (error) {
				await documents.discard(file);
				throw error;
			}
			return present(id, user.id);
		});
	});

	/** Always a download, never shown by the browser as a page of the platform */
	app.get("/api/documents/:id/file", async (request, reply) => {
		const row = await load(request);
		const data = await documents.read(row.file, row.wrappedKey);
		if (data === null) throw new ApiError(410, "document_lost", "The file is no longer readable");
		const name = row.title || NAMES[request.auth!.user.locale === "it" ? "it" : "en"][row.kind];
		reply.header("content-disposition", `attachment; filename="${encodeURIComponent(`${name}.${EXTENSIONS[row.mime]}`)}"`);
		reply.header("cache-control", "private, no-store");
		reply.header("x-content-type-options", "nosniff");
		reply.header("content-security-policy", "default-src 'none'; sandbox");
		return reply.type(row.mime).send(data);
	});

	app.patch("/api/documents/:id", async (request) => {
		const { remind: wanted, ...body } = parse(changes, request.body);
		const row = await load(request);
		const { user } = request.auth!;
		const next = { ...row, ...body };
		await sql.begin(async tx => {
			const db = tx as unknown as Sql;
			await checkLinks(db, row.deviceId, next);
			await tx`
				UPDATE documents SET kind = ${next.kind}, title = ${next.title}, note = ${next.note}, expires_on = ${next.expiresOn},
					expense_id = ${next.expenseId}, refuel_id = ${next.refuelId}, maintenance_log_id = ${next.maintenanceLogId}
				WHERE id = ${row.id}`;
			if (wanted ?? (row.deadlineId !== null && next.expiresOn !== null)) await remind(tx, row.id, row.deviceId, user.locale, next, row.deadlineId);
			else if (row.deadlineId !== null) await tx`DELETE FROM maintenance WHERE id = ${row.deadlineId}`;
		});
		return present(row.deviceId, user.id);
	});

	/** The key goes away with the row: the file can't be read any more (tidy deletes it later) */
	app.delete("/api/documents/:id", async (request) => {
		const row = await load(request);
		await sql`DELETE FROM documents WHERE id = ${row.id}`;
		return present(row.deviceId, request.auth!.user.id);
	});
}
