import { expect, test, type Page } from "@playwright/test";
import { api, fill, open, press, response, reveal, shown, signedIn, t, tap } from "./support.ts";
import { Tracker } from "./tracker.ts";

// The papers of a car: an expense with its receipt taken from a file, the registration among the
// documents with its preview, the file only for the owner, everything gone when deleted.

test.describe.configure({ mode: "serial" });

const NAME = "Documenti e2e";
const tracker = new Tracker("355689071234569");
let owner: Page;
let device = 0;

interface Documents { documents: { id: number; kind: string; expenseId: number | null }[] }

/** A photo as a phone would send it: a picture drawn by the browser */
const picture = (page: Page) => page.evaluate(() => {
	const canvas = document.createElement("canvas");
	canvas.width = 600;
	canvas.height = 400;
	const context = canvas.getContext("2d")!;
	context.fillStyle = "#e8eef2";
	context.fillRect(0, 0, 600, 400);
	context.fillStyle = "#123";
	context.font = "32px sans-serif";
	context.fillText("Carta di circolazione", 40, 80);
	return canvas.toDataURL("image/png").split(",")[1]!;
}).then(data => Buffer.from(data, "base64"));

/** Chooses a file in the sheet of the sources */
async function choose (source: string, name: string, mimeType: string, buffer: Buffer): Promise<void> {
	const chooser = owner.waitForEvent("filechooser");
	await owner.getByRole("button", { name: new RegExp(`^${t(source)}`) }).click();
	await (await chooser).setFiles({ name, mimeType, buffer });
}

test.beforeAll(async ({ browser }) => {
	owner = await signedIn(browser, "amministratore");
	({ id: device } = await api<{ id: number }>(owner, "POST", "/api/devices/claim", { imei: tracker.imei, code: tracker.code, name: NAME }));
	await api(owner, "PATCH", `/api/devices/${device}`, { plate: "GH789KL" });
});
test.afterAll(async () => {
	await owner.context().close();
});

test("an expense with its receipt", async () => {
	await open(owner, `/devices/${device}/expenses`);
	await tap(owner, t("addExpense"));
	await fill(owner, t("refuelCost"), "84,50");
	await owner.getByRole("button", { name: new RegExp(t("expenseCategory")) }).click();
	await owner.getByText(t("expTyres")).or(owner.getByLabel(t("expTyres"))).last().click();
	const added = response(owner, `/api/devices/${device}/expenses`, "POST");
	await tap(owner, t("save"));
	expect((await added).ok()).toBe(true);
	await press(await reveal(owner, owner.getByRole("button", { name: /84,50/ })));
	await tap(owner, t("addReceipt"));
	const uploaded = response(owner, `/api/devices/${device}/documents`, "POST");
	await choose("docFromFile", "ricevuta.pdf", "application/pdf", Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"));
	const answer = await uploaded;
	expect(answer.ok(), await answer.text()).toBe(true);
	await expect(owner.getByRole("button", { name: t("openReceipt"), exact: true })).toBeVisible();
	await tap(owner, t("cancel"));
});

test("the registration among the documents, with its preview", async () => {
	await open(owner, `/devices/${device}/documents`);
	await expect(shown(owner, t("docReceipts"))).toBeVisible();
	await tap(owner, t("addDocument"));
	await choose("docFromPhotos", "libretto.png", "image/png", await picture(owner));
	const uploaded = response(owner, `/api/devices/${device}/documents`, "POST");
	await tap(owner, t("save"));
	const { documents } = await (await uploaded).json() as Documents;
	const registration = documents.find(item => item.kind === "registration")!;
	const content = response(owner, `/api/documents/${registration.id}/file`);
	await owner.getByRole("button", { name: new RegExp(`^${t("docRegistration")}`) }).first().click();
	expect((await content).headers()).toMatchObject({ "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
	await expect(owner.getByRole("img", { name: t("docRegistration") })).toBeVisible();
	expect(documents.filter(item => item.expenseId !== null)).toHaveLength(1);
});

test("only for the owner, and gone when deleted", async ({ browser }) => {
	const { documents } = await api<Documents>(owner, "GET", `/api/devices/${device}/documents`);
	const other = await signedIn(browser, "bea");
	for (const item of documents) expect((await other.request.get(`/api/documents/${item.id}/file`)).status()).toBe(404);
	await other.context().close();
	for (const item of documents) {
		await api(owner, "DELETE", `/api/documents/${item.id}`);
		expect((await owner.request.get(`/api/documents/${item.id}/file`)).status()).toBe(404);
	}
});
