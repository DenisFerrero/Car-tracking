import crypto from "node:crypto";
import { readJson } from "./download.ts";

// Firebase Cloud Messaging HTTP v1, without the Google SDK: a JWT signed with the key of
// the service account gives an OAuth token (cached for 50 minutes). Only data messages:
// their content is encrypted for the phone (src/services/push.ts), Google sees ciphertext.

interface ServiceAccount {
	project_id: string;
	client_email: string;
	private_key: string;
}

export type PushResult = "ok" | "invalid" | "error";

export interface FcmEndpoints {
	token: string;
	api: string;
}

/** Client options of the Android app, from its google-services.json: given to the app by /api/config */
export interface FirebaseApp {
	apiKey: string;
	appId: string;
	senderId: string;
	projectId: string;
}

export function parseServiceAccount (json: string): ServiceAccount {
	const account = JSON.parse(json) as Partial<ServiceAccount>;
	if (!account.project_id || !account.client_email || !account.private_key) {
		throw new Error("FCM_SERVICE_ACCOUNT is not the key of a Firebase service account");
	}
	return account as ServiceAccount;
}

/** The client of the Android package in a google-services.json */
export function parseFirebaseApp (json: string, packageName: string): FirebaseApp {
	const file = JSON.parse(json) as {
		project_info?: { project_number?: string; project_id?: string };
		client?: { client_info?: { mobilesdk_app_id?: string; android_client_info?: { package_name?: string } }; api_key?: { current_key?: string }[] }[];
	};
	const client = file.client?.find(c => c.client_info?.android_client_info?.package_name === packageName);
	const app = {
		apiKey: client?.api_key?.[0]?.current_key ?? "",
		appId: client?.client_info?.mobilesdk_app_id ?? "",
		senderId: file.project_info?.project_number ?? "",
		projectId: file.project_info?.project_id ?? ""
	};
	if (Object.values(app).some(value => value === "")) {
		throw new Error(`FCM_APP: no Android app ${packageName} in the google-services.json`);
	}
	return app;
}

/** INVALID_ARGUMENT of FCM about the registration token, not about the rest of the message */
export function aboutToken (body: unknown): boolean {
	const error = (body as { error?: { message?: unknown; details?: unknown } } | null)?.error;
	if (typeof error?.message === "string" && /registration token/i.test(error.message)) return true;
	const details = Array.isArray(error?.details) ? error.details as { fieldViolations?: unknown }[] : [];
	return details.some(detail => Array.isArray(detail?.fieldViolations)
		&& detail.fieldViolations.some((violation: { field?: unknown } | null) => violation?.field === "message.token"));
}

export class Fcm {
	readonly #account: ServiceAccount;
	readonly #endpoints: FcmEndpoints;
	#token: { value: string; expires: number } | null = null;
	#asking: Promise<string> | null = null;

	constructor (account: ServiceAccount, endpoints: FcmEndpoints) {
		this.#account = account;
		this.#endpoints = endpoints;
	}

	/** The OAuth token, asked once for the messages sent together */
	async #accessToken (): Promise<string> {
		if (this.#token && this.#token.expires > Date.now()) return this.#token.value;
		return this.#asking ??= this.#askToken().finally(() => { this.#asking = null; });
	}

	async #askToken (): Promise<string> {
		const now = Math.floor(Date.now() / 1000);
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
			iss: this.#account.client_email,
			scope: "https://www.googleapis.com/auth/firebase.messaging",
			aud: this.#endpoints.token,
			iat: now,
			exp: now + 3600
		})}`;
		const signature = crypto.sign("RSA-SHA256", Buffer.from(unsigned), this.#account.private_key).toString("base64url");

		const response = await fetch(this.#endpoints.token, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
			redirect: "error",
			signal: AbortSignal.timeout(10e3)
		});
		if (!response.ok) throw new Error(`FCM authentication failed: HTTP ${response.status}`);
		const body = await response.json() as { access_token: string };
		this.#token = { value: body.access_token, expires: Date.now() + 50 * 60e3 };
		return body.access_token;
	}

	/** Data message (no notification block: the app shows it), high priority wakes the phone */
	async send (token: string, data: Record<string, string>, urgent: boolean): Promise<PushResult> {
		const response = await fetch(`${this.#endpoints.api}/v1/projects/${this.#account.project_id}/messages:send`, {
			method: "POST",
			headers: { authorization: `Bearer ${await this.#accessToken()}`, "content-type": "application/json" },
			body: JSON.stringify({ message: { token, data, android: { priority: urgent ? "high" : "normal", ttl: "86400s" } } }),
			redirect: "error",
			signal: AbortSignal.timeout(10e3)
		});
		if (response.ok) return "ok";
		// UNREGISTERED: app uninstalled, token replaced
		if (response.status === 404) return "invalid";
		// A token that isn't one; any other 400 is about the message, the phone keeps its registration
		if (response.status === 400 && aboutToken(await readJson(response, 64 * 1024).catch(() => null))) return "invalid";
		return "error";
	}
}
