import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { looksLikeApi } from "../app.ts";
import type { Config } from "../config.ts";
import { isAdminRoute, isApiRoute, registerAuth } from "./session.ts";
import type { Sessions } from "./session.ts";

test("access is decided on the route pattern, never on the raw path", () => {
	assert.equal(isApiRoute("/api/devices"), true);
	assert.equal(isApiRoute("/tracker"), false);
	assert.equal(isApiRoute("/*"), false);
	assert.equal(isApiRoute(undefined), false);
	assert.equal(isAdminRoute("/api/admin/users/:id"), true);
	assert.equal(isAdminRoute("/api/administrator"), false);
	assert.equal(isAdminRoute(undefined), false);
});

test("any spelling of /api looks like the API (rate limit, answer without a route)", () => {
	for (const url of ["/api", "/api/devices", "/%61pi/devices", "/API/x", "//api//x", "/Api/x?y=1", "/%2561pi", "/%252561pi/x"]) {
		assert.equal(looksLikeApi(url), true, url);
	}
	for (const url of ["/", "/main.dart.js", "/apix", "/device/1", "/%E0%A4%A", "/%25E0%A4%A"]) assert.equal(looksLikeApi(url), false, url);
});

test("an administration route can't be public", async () => {
	const app = Fastify();
	registerAuth(app, {} as Sessions, { PUBLIC_URL: "http://localhost" } as Config);
	await assert.rejects(async () => {
		app.get("/api/admin/open", { config: { auth: "none" } }, async () => ({}));
		await app.ready();
	}, /can't be public/);
	await app.close();
});
