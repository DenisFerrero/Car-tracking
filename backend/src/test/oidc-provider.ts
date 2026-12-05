import crypto from "node:crypto";
import http from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK } from "jose";

// OpenID Connect provider for the tests, in the place of Authelia: discovery, signing keys,
// authorization (a page with one button per user, or authorize() in the backend tests that
// play the browser), token endpoint with client_secret_basic and PKCE S256, userinfo.
// Switches simulate the failures. Also a standalone server for the e2e tests:
//   FAKE_OIDC_ISSUER=http://ct-e2e-oidc:9000 FAKE_OIDC_SECRET=... node src/test/oidc-provider.ts

export interface FakeUser {
	sub: string;
	email?: string;
	name?: string;
	groups: string[];
}

interface Grant {
	user: FakeUser;
	clientId: string;
	redirectUri: string;
	challenge: string;
	nonce: string;
	authTime: number;
}

interface Key {
	kid: string;
	privateKey: CryptoKey;
	jwk: JWK;
}

async function newKey (): Promise<Key> {
	const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
	const kid = crypto.randomUUID();
	return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

export class FakeOidcProvider {
	readonly clientId: string;
	readonly secret: string;
	readonly users: FakeUser[];
	issuer = "";
	// Failures
	down = false;
	groupsOnlyInUserInfo = false;
	signWithUnknownKey = false;
	tamperNonce = false;
	discoveryIssuer: string | null = null;
	tokenStatus = 200;
	userInfoSubject: string | null = null;
	hugeResponse = false;
	authTimeOffset = 0;
	/** An id_token without auth_time */
	noAuthTime = false;
	/** Requests received by the token endpoint */
	tokenRequests = 0;
	#server: http.Server | null = null;
	#key!: Key;
	#grants = new Map<string, Grant>();
	#accessTokens = new Map<string, FakeUser>();

	constructor (options: { clientId?: string; secret?: string; users?: FakeUser[] } = {}) {
		this.clientId = options.clientId ?? "car-tracking";
		this.secret = options.secret ?? "fake-oidc-client-secret-0123456789abcdef";
		this.users = options.users ?? [];
	}

	async start (port = 0, issuer?: string): Promise<this> {
		this.#key = await newKey();
		this.#server = http.createServer((request, response) => {
			this.#handle(request, response).catch(error => {
				response.writeHead(500).end(String(error));
			});
		});
		await new Promise<void>(resolve => this.#server!.listen(port, "0.0.0.0", resolve));
		const address = this.#server.address() as { port: number };
		this.issuer = issuer ?? `http://127.0.0.1:${address.port}`;
		return this;
	}

	async close (): Promise<void> {
		await new Promise(resolve => this.#server?.close(resolve));
	}

	/** New signing key (rotation at the provider) */
	async rotate (): Promise<void> {
		this.#key = await newKey();
	}

	/** The browser at the authorization endpoint: the user logs in, back to the client */
	authorize (url: string, user: FakeUser): string {
		const params = new URL(url).searchParams;
		if (params.get("response_type") !== "code" || params.get("client_id") !== this.clientId || params.get("code_challenge_method") !== "S256" ||
			!params.get("scope")?.split(" ").includes("groups")) throw new Error(`Bad authorization request ${url}`);
		const code = crypto.randomBytes(24).toString("base64url");
		this.#grants.set(code, {
			user,
			clientId: params.get("client_id")!,
			redirectUri: params.get("redirect_uri")!,
			challenge: params.get("code_challenge")!,
			nonce: params.get("nonce")!,
			authTime: Math.floor(Date.now() / 1000) + this.authTimeOffset
		});
		const back = new URL(params.get("redirect_uri")!);
		back.searchParams.set("code", code);
		back.searchParams.set("state", params.get("state")!);
		back.searchParams.set("iss", this.issuer);
		return back.toString();
	}

	/** The user outside the group of the service (Authelia: access_denied) */
	deny (url: string, error = "access_denied"): string {
		const params = new URL(url).searchParams;
		const back = new URL(params.get("redirect_uri")!);
		back.searchParams.set("error", error);
		back.searchParams.set("state", params.get("state")!);
		return back.toString();
	}

	async #handle (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
		const url = new URL(request.url!, this.issuer);
		const json = (status: number, body: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(this.hugeResponse ? "x".repeat(1024 * 1024 + 10) : JSON.stringify(body));
		};
		if (this.down) return json(503, { error: "down" });

		switch (url.pathname) {
			case "/.well-known/openid-configuration":
				return json(200, {
					issuer: this.discoveryIssuer ?? this.issuer,
					authorization_endpoint: `${this.issuer}/authorize`,
					token_endpoint: `${this.issuer}/token`,
					jwks_uri: `${this.issuer}/jwks`,
					userinfo_endpoint: `${this.issuer}/userinfo`
				});
			case "/jwks":
				return json(200, { keys: [this.#key.jwk] });
			case "/authorize": {
				// Page of the e2e tests: one button per user
				const links = this.users.map(user =>
					`<li><a id="user-${user.sub}" href="/authorize/as?user=${encodeURIComponent(user.sub)}&${url.searchParams}">${user.name ?? user.sub}</a></li>`).join("");
				response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				return void response.end(`<!doctype html><title>Fake OIDC</title><ul>${links}<li><a id="deny" href="/authorize/deny?${url.searchParams}">deny</a></li></ul>`);
			}
			case "/authorize/as": {
				const user = this.users.find(item => item.sub === url.searchParams.get("user"));
				if (!user) return json(400, { error: "unknown user" });
				// Authelia answers 303 too
				response.writeHead(303, { location: this.authorize(url.toString(), user) });
				return void response.end();
			}
			case "/authorize/deny":
				response.writeHead(303, { location: this.deny(url.toString()) });
				return void response.end();
			case "/token":
				return this.#token(request, json);
			case "/userinfo": {
				const user = this.#accessTokens.get((request.headers.authorization ?? "").replace(/^Bearer /, ""));
				if (!user) return json(401, { error: "invalid_token" });
				return json(200, { sub: this.userInfoSubject ?? user.sub, email: user.email, name: user.name, groups: user.groups });
			}
			default:
				return json(404, { error: "not_found" });
		}
	}

	async #token (request: http.IncomingMessage, json: (status: number, body: unknown) => void): Promise<void> {
		this.tokenRequests++;
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const form = new URLSearchParams(Buffer.concat(chunks).toString());
		const [id, secret] = Buffer.from((request.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().split(":").map(decodeURIComponent);
		if (id !== this.clientId || secret !== this.secret) return json(401, { error: "invalid_client" });
		const grant = this.#grants.get(form.get("code") ?? "");
		this.#grants.delete(form.get("code") ?? "");
		if (!grant || form.get("grant_type") !== "authorization_code" || form.get("redirect_uri") !== grant.redirectUri) return json(400, { error: "invalid_grant" });
		const challenge = crypto.createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
		if (challenge !== grant.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" });
		if (this.tokenStatus !== 200) return json(this.tokenStatus, { error: "server_error" });

		const accessToken = crypto.randomBytes(24).toString("base64url");
		this.#accessTokens.set(accessToken, grant.user);
		const key = this.signWithUnknownKey ? await newKey() : this.#key;
		const claims = {
			nonce: this.tamperNonce ? "tampered" : grant.nonce,
			...(this.noAuthTime ? {} : { auth_time: grant.authTime }),
			...(grant.user.email !== undefined && !this.groupsOnlyInUserInfo ? { email: grant.user.email, email_verified: true } : {}),
			...(grant.user.name !== undefined ? { name: grant.user.name } : {}),
			...(this.groupsOnlyInUserInfo ? {} : { groups: grant.user.groups })
		};
		const idToken = await new SignJWT(claims)
			.setProtectedHeader({ alg: "RS256", kid: key.kid })
			.setIssuer(this.issuer)
			.setAudience(grant.clientId)
			.setSubject(grant.user.sub)
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(key.privateKey);
		return json(200, { access_token: accessToken, token_type: "Bearer", expires_in: 3600, id_token: idToken });
	}
}

// Standalone (e2e): users from FAKE_OIDC_USERS (JSON) or the three of the tests
if (import.meta.main) {
	const users: FakeUser[] = process.env.FAKE_OIDC_USERS ? JSON.parse(process.env.FAKE_OIDC_USERS) : [
		{ sub: "amministratore", email: "admin@e2e.invalid", name: "Amministratore", groups: ["car-tracking", "car-tracking-admin"] },
		{ sub: "bea", email: "bea@e2e.invalid", name: "Bea Bianchi", groups: ["car-tracking"] },
		{ sub: "ospite", email: "ospite@e2e.invalid", name: "Ospite", groups: [] }
	];
	const provider = await new FakeOidcProvider({ secret: process.env.FAKE_OIDC_SECRET, users })
		.start(Number(process.env.FAKE_OIDC_PORT ?? 9000), process.env.FAKE_OIDC_ISSUER);
	console.log(`Fake OpenID Connect provider on ${provider.issuer}`);
}
