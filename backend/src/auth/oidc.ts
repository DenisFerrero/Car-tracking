import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { createLocalJWKSet, errors, jwtVerify } from "jose";
import type { JSONWebKeySet } from "jose";
import { z } from "zod";
import type { Config } from "../config.ts";

// OpenID Connect client of the login (Authelia): authorization code flow with PKCE (S256),
// confidential client (client_secret_basic). Discovery and signing keys are cached; an
// unknown key id fetches the keys again (rotation). The provider decides who may enter
// (group and two factors, authorization policy of the client); the backend checks the
// groups again and maps the admin group to the role.

export interface OidcSettings {
	issuer: string;
	clientId: string;
	clientSecret: string;
	redirectUri: string;
	scopes: string;
	/** Certificate trusted for the provider (self-signed Authelia of development), PEM */
	ca?: Buffer;
}

export interface OidcIdentity {
	subject: string;
	email: string | null;
	name: string | null;
	groups: string[];
	/** Time of the authentication at the provider, seconds */
	authTime: number | null;
}

/** 'unavailable': the provider can't be reached; 'failed': invalid answer or token */
export class OidcError extends Error {
	readonly kind: "unavailable" | "failed";

	constructor (kind: "unavailable" | "failed", message: string) {
		super(message);
		this.kind = kind;
	}
}

const TIMEOUT = 10e3;
const MAX_BODY = 1024 * 1024;
const DISCOVERY_TTL = 3600e3;
// Clocks of the two servers may differ a little
const CLOCK_TOLERANCE = 120;
// Algorithms of the signing keys Authelia can use
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"];

const discoverySchema = z.looseObject({
	issuer: z.string(),
	authorization_endpoint: z.url(),
	token_endpoint: z.url(),
	jwks_uri: z.url(),
	userinfo_endpoint: z.url().optional()
});
type Discovery = z.infer<typeof discoverySchema>;

const jwksSchema = z.looseObject({ keys: z.array(z.looseObject({ kty: z.string() })) });
const tokenSchema = z.looseObject({ id_token: z.string().min(1), access_token: z.string().optional() });
const groupsSchema = z.array(z.string()).optional();
const claimsSchema = z.looseObject({
	sub: z.string().min(1).max(255),
	nonce: z.string().optional(),
	azp: z.string().optional(),
	email: z.string().optional(),
	name: z.string().optional(),
	preferred_username: z.string().optional(),
	groups: groupsSchema,
	auth_time: z.number().optional()
});
const userInfoSchema = z.looseObject({
	sub: z.string(),
	email: z.string().optional(),
	name: z.string().optional(),
	preferred_username: z.string().optional(),
	groups: groupsSchema
});

/** Settings of the client from the configuration: the secret from its file (kit of homelab-edge) or the value */
export function oidcSettings (config: Config): OidcSettings {
	const secret = config.OIDC_CLIENT_SECRET_FILE ? readFile(config.OIDC_CLIENT_SECRET_FILE, "OIDC_CLIENT_SECRET_FILE").toString("utf8").trim() : config.OIDC_CLIENT_SECRET.trim();
	// The kit generates 64 characters; short values are a mistake (or a test)
	if (secret.length < (config.NODE_ENV === "production" ? 32 : 1)) throw new Error("OIDC client secret missing or too short (OIDC_CLIENT_SECRET_FILE)");
	return {
		issuer: config.OIDC_ISSUER,
		clientId: config.OIDC_CLIENT_ID,
		clientSecret: secret,
		redirectUri: `${config.PUBLIC_URL}/api/auth/oidc/callback`,
		scopes: "openid profile email groups",
		...(config.OIDC_CA_FILE ? { ca: readFile(config.OIDC_CA_FILE, "OIDC_CA_FILE") } : {})
	};
}

function readFile (file: string, setting: string): Buffer {
	try {
		return fs.readFileSync(file);
	} catch (error) {
		throw new Error(`${setting}: can't read ${file} (${(error as NodeJS.ErrnoException).code})`);
	}
}

interface HttpResponse {
	status: number;
	body: unknown;
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

export class OidcClient {
	readonly #settings: OidcSettings;
	readonly #agent: https.Agent | undefined;
	#discovery: { value: Discovery; at: number } | null = null;
	#keys: ReturnType<typeof createLocalJWKSet> | null = null;

	constructor (settings: OidcSettings) {
		this.#settings = settings;
		this.#agent = settings.ca ? new https.Agent({ ca: settings.ca }) : undefined;
	}

	get issuer (): string {
		return this.#settings.issuer;
	}

	/** Address of the authorization request; 'fresh' asks the provider for a new authentication */
	async authorizationUrl (request: { state: string; nonce: string; challenge: string; fresh: boolean }): Promise<string> {
		const discovery = await this.#discover();
		const url = new URL(discovery.authorization_endpoint);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: this.#settings.clientId,
			redirect_uri: this.#settings.redirectUri,
			scope: this.#settings.scopes,
			state: request.state,
			nonce: request.nonce,
			code_challenge: request.challenge,
			code_challenge_method: "S256",
			// No max_age=0: Authelia would find every login, even the one just made, too old;
			// the backend checks auth_time itself
			...(request.fresh ? { prompt: "login" } : {})
		}).toString();
		return url.toString();
	}

	/** Code of the callback -> verified identity of the user */
	async redeem (code: string, verifier: string, nonce: string): Promise<OidcIdentity> {
		const discovery = await this.#discover();
		const basic = Buffer.from(`${encodeURIComponent(this.#settings.clientId)}:${encodeURIComponent(this.#settings.clientSecret)}`).toString("base64");
		const response = await this.#request(discovery.token_endpoint, {
			method: "POST",
			headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.#settings.redirectUri, code_verifier: verifier }).toString()
		});
		if (response.status !== 200) throw new OidcError("failed", `Token endpoint answered ${response.status}`);
		const tokens = tokenSchema.safeParse(response.body);
		if (!tokens.success) throw new OidcError("failed", "Token response without id_token");

		const claims = claimsSchema.safeParse(await this.#verify(tokens.data.id_token));
		if (!claims.success) throw new OidcError("failed", "Invalid claims in the id_token");
		const token = claims.data;
		if (token.nonce !== nonce) throw new OidcError("failed", "Nonce mismatch");
		if (token.azp !== undefined && token.azp !== this.#settings.clientId) throw new OidcError("failed", "Token issued to another client");

		const identity: OidcIdentity = {
			subject: token.sub,
			email: token.email ?? null,
			name: token.name ?? token.preferred_username ?? null,
			groups: token.groups ?? [],
			authTime: token.auth_time ?? null
		};
		// Groups and email can come only from the userinfo endpoint, depending on the claims policy
		if ((token.groups === undefined || token.email === undefined) && tokens.data.access_token && discovery.userinfo_endpoint) {
			const info = await this.#request(discovery.userinfo_endpoint, { method: "GET", headers: { authorization: `Bearer ${tokens.data.access_token}` } });
			const parsed = userInfoSchema.safeParse(info.body);
			if (info.status !== 200 || !parsed.success) throw new OidcError("failed", "Invalid userinfo response");
			if (parsed.data.sub !== token.sub) throw new OidcError("failed", "Userinfo of another subject");
			identity.email ??= parsed.data.email ?? null;
			identity.name ??= parsed.data.name ?? parsed.data.preferred_username ?? null;
			if (token.groups === undefined) identity.groups = parsed.data.groups ?? [];
		}
		return identity;
	}

	async #verify (idToken: string): Promise<unknown> {
		const options = { issuer: this.#settings.issuer, audience: this.#settings.clientId, algorithms: ALGORITHMS, clockTolerance: CLOCK_TOLERANCE };
		for (let attempt = 0; ; attempt++) {
			try {
				this.#keys ??= await this.#loadKeys();
				return (await jwtVerify(idToken, this.#keys, options)).payload;
			} catch (error) {
				// New signing key at the provider: fetch the keys once more
				if (error instanceof errors.JWKSNoMatchingKey && attempt === 0) {
					this.#keys = null;
					continue;
				}
				if (error instanceof OidcError) throw error;
				throw new OidcError("failed", `Invalid id_token: ${(error as Error).message}`);
			}
		}
	}

	async #loadKeys (): Promise<ReturnType<typeof createLocalJWKSet>> {
		const discovery = await this.#discover();
		const response = await this.#request(discovery.jwks_uri, { method: "GET" });
		const keys = jwksSchema.safeParse(response.body);
		if (response.status !== 200 || !keys.success) throw new OidcError("unavailable", "Invalid signing keys");
		return createLocalJWKSet(keys.data as JSONWebKeySet);
	}

	async #discover (): Promise<Discovery> {
		if (this.#discovery && Date.now() - this.#discovery.at < DISCOVERY_TTL) return this.#discovery.value;
		const response = await this.#request(`${trimSlash(this.#settings.issuer)}/.well-known/openid-configuration`, { method: "GET" });
		const discovery = discoverySchema.safeParse(response.body);
		if (response.status !== 200 || !discovery.success) throw new OidcError("unavailable", `Discovery answered ${response.status}`);
		// The issuer of the tokens must be the configured one (no mix-up between providers)
		if (trimSlash(discovery.data.issuer) !== trimSlash(this.#settings.issuer)) throw new OidcError("failed", "Discovery of another issuer");
		this.#discovery = { value: discovery.data, at: Date.now() };
		return discovery.data;
	}

	#request (url: string, options: { method: string; headers?: Record<string, string>; body?: string }): Promise<HttpResponse> {
		const target = new URL(url);
		const transport = target.protocol === "https:" ? https : http;
		return new Promise((resolve, reject) => {
			const request = transport.request(target, {
				method: options.method,
				headers: { accept: "application/json", ...options.headers },
				timeout: TIMEOUT,
				...(this.#agent && target.protocol === "https:" ? { agent: this.#agent } : {})
			}, response => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > MAX_BODY) response.destroy(new Error("Response too large"));
					else chunks.push(chunk);
				});
				response.on("error", error => reject(new OidcError("unavailable", error.message)));
				response.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let body: unknown = null;
					try {
						body = text ? JSON.parse(text) : null;
					} catch {
						// Not JSON: the schemas reject it
					}
					resolve({ status: response.statusCode ?? 0, body });
				});
			});
			request.on("timeout", () => request.destroy(new Error("Timeout")));
			request.on("error", error => reject(new OidcError("unavailable", error.message)));
			request.end(options.body);
		});
	}
}
