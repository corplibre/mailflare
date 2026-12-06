import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { oidcIdentities } from "@/db/schema/rex";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import type { ProvisionEnv } from "./provision";

/**
 * JMAP over an OIDC access token (a client that signs in at the IdP itself, such as Twake Mail).
 * Logto hands out opaque access tokens unless an API resource is requested, so the token is checked at the
 * issuer's userinfo endpoint. The person must already have an account here: the verified e-mail picks it once,
 * the IdP subject is then bound, and nothing is ever created.
 */
const CACHE_MS = 60_000;
const cache = new Map<string, { until: number; userId: string | null }>();

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function authenticateOidcBearer(env: ProvisionEnv, token: string): Promise<ApiAuthResult | null> {
	const issuer = env.OIDC_ISSUER?.trim().replace(/\/+$/, "");
	if (!issuer || token.length < 20 || token.length > 4096) return null;
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB });
	const tokenKey = await sha256Hex(token);
	let userId: string | null;
	const hit = cache.get(tokenKey);
	if (hit && hit.until > Date.now()) userId = hit.userId;
	else {
		userId = null;
		const response = await fetch(`${issuer}/me`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
		if (response?.ok) {
			const claims = (await response.json().catch(() => null)) as { sub?: string; email?: string; email_verified?: boolean } | null;
			if (claims?.sub) {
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
		if (cache.size > 500) cache.clear();
		cache.set(tokenKey, { until: Date.now() + CACHE_MS, userId });
	}
	if (!userId) return null;
	const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
	if (!user || user.disabled || user.deletedAt) return null;
	return { keyId: `oidc:${tokenKey.slice(0, 16)}`, keyKind: "device", userId: user.id, email: user.email, scopes: ["jmap"], mailboxIds: null, user };
}
