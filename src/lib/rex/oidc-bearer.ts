import { and, eq } from "drizzle-orm";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { oidcIdentities } from "@/db/schema/rex";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import type { ProvisionEnv } from "./provision";

/**
 * JMAP over an OIDC access token (a client that signs in at the IdP itself, such as the RE-X Mail app).
 *
 * Production form: the token is a JWT access token issued for an API resource (RFC 8707). Its signature is checked
 * against the issuer's JWKS and its `aud` must be one of OIDC_JMAP_AUDIENCE, so a token the same IdP issued for
 * some other application is refused. OIDC_ALLOWED_CLIENTS (optional) limits the `client_id` as well.
 * Opaque tokens are refused unless OIDC_ALLOW_OPAQUE=true (local development): they can only be checked at the
 * userinfo endpoint, which says nothing about who the token was issued for.
 *
 * The person must already have an account here: the verified e-mail picks it once, the IdP subject is then bound,
 * and nothing is ever created. Disabled or deleted users are refused on every request.
 */
const CACHE_MS = 60_000;
const cache = new Map<string, { until: number; userId: string | null }>();
type OidcEnv = ProvisionEnv & { OIDC_JMAP_AUDIENCE?: string; OIDC_ALLOWED_CLIENTS?: string; OIDC_ALLOW_OPAQUE?: string };
let testJwks: Parameters<typeof createLocalJWKSet>[0] | undefined;
/** Test hook: verify against a fixed key set instead of fetching the issuer's. */
export function setOidcJwksForTest(jwks: typeof testJwks) {
	testJwks = jwks;
	cache.clear();
}
const list = (value: string | undefined) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
const looksLikeJwt = (token: string) => token.split(".").length === 3;

/** The subject of a JWT access token issued for this service, or null. */
async function verifiedSubject(env: OidcEnv, issuer: string, token: string): Promise<string | null> {
	const audience = list(env.OIDC_JMAP_AUDIENCE);
	if (!audience.length) return null;
	try {
		const keys = testJwks ? createLocalJWKSet(testJwks) : createRemoteJWKSet(new URL(`${issuer}/jwks`));
		const { payload } = await jwtVerify(token, keys, { issuer, audience, requiredClaims: ["sub", "exp"] });
		const clients = list(env.OIDC_ALLOWED_CLIENTS);
		if (clients.length && !clients.includes(String(payload.client_id ?? ""))) return null;
		return String(payload.sub);
	} catch {
		return null;
	}
}


async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function authenticateOidcBearer(env: OidcEnv, token: string): Promise<ApiAuthResult | null> {
	const issuer = env.OIDC_ISSUER?.trim().replace(/\/+$/, "");
	if (!issuer || token.length < 20 || token.length > 4096) return null;
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB });
	const tokenKey = await sha256Hex(token);
	const cacheKey = `${env.MAILFLARE_TENANT?.id ?? ""}:${tokenKey}`;
	let userId: string | null;
	const hit = cache.get(cacheKey);
	if (hit && hit.until > Date.now()) userId = hit.userId;
	else {
		userId = null;
		const jwt = looksLikeJwt(token);
		const subject = jwt ? await verifiedSubject(env, issuer, token) : null;
		if ((jwt && subject) || (!jwt && env.OIDC_ALLOW_OPAQUE === "true")) {
			const [boundBySubject] = subject ? await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, issuer), eq(oidcIdentities.subject, subject))).limit(1) : [];
			if (boundBySubject) userId = boundBySubject.userId;
			else {
				// First use (or an opaque token): the issuer's userinfo gives the verified e-mail that picks the existing account once.
				const response = await fetch(`${issuer}/me`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
				const claims = response?.ok ? ((await response.json().catch(() => null)) as { sub?: string; email?: string; email_verified?: boolean } | null) : null;
				if (claims?.sub && (!subject || claims.sub === subject)) {
					const [bound] = await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, issuer), eq(oidcIdentities.subject, claims.sub))).limit(1);
					if (bound) userId = bound.userId;
					else if (claims.email_verified === true && claims.email) {
						const [byEmail] = await db.select().from(users).where(eq(users.email, claims.email.toLowerCase())).limit(1);
						const [other] = byEmail ? await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, issuer), eq(oidcIdentities.userId, byEmail.id))).limit(1) : [];
						if (byEmail && !other) {
							await db.insert(oidcIdentities).values({ issuer, subject: claims.sub, userId: byEmail.id });
							userId = byEmail.id;
						}
					}
				}
			}
		}
		if (cache.size > 500) cache.clear();
		cache.set(cacheKey, { until: Date.now() + CACHE_MS, userId });
	}
	if (!userId) return null;
	const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
	if (!user || user.disabled || user.deletedAt) return null;
	return { keyId: `oidc:${tokenKey.slice(0, 16)}`, keyKind: "device", userId: user.id, email: user.email, scopes: ["jmap"], mailboxIds: null, user };
}
