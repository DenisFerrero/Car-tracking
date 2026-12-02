import crypto from "node:crypto";

// Random tokens (sessions, login codes, phone upload tokens, public links), stored hashed.

export function randomToken (bytes = 32): string {
	return crypto.randomBytes(bytes).toString("base64url");
}

/** Tokens are stored hashed: a database dump doesn't give usable sessions or links */
export function hashToken (token: string): Buffer {
	return crypto.createHash("sha256").update(token).digest();
}

/** PKCE S256 challenge of a verifier (RFC 7636) */
export function pkceChallenge (verifier: string): string {
	return crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Same string, in constant time */
export function sameSecret (a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && crypto.timingSafeEqual(left, right);
}
