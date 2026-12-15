import { and, eq, sql } from "drizzle-orm";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { oidcIdentities } from "@/db/schema/rex";

/**
 * Browser sign-in at an OpenID Connect provider (authorization code flow with PKCE), for the multi-tenant
 * deployment. It signs in accounts that already exist and never creates one.
 */
export type SsoConfig = { issuer: string; clientId: string; clientSecret: string; organization?: string };

export const SSO_FLOW_COOKIE = "mf_oidc_flow";
export const SSO_PATH = "/api/auth/oidc";
export const SSO_CALLBACK_PATH = `${SSO_PATH}/callback`;
export type SsoError = "no_account" | "disabled" | "second_factor" | "organization" | "rate_limited" | "failed";

/** Off unless this is a tenant with a complete configuration (see tenancy/sso.ts). */
export function getSsoConfig(env: CloudflareEnv): SsoConfig | null {
	if (typeof env.MAILFLARE_TENANT !== "object") return null;
	const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret, OIDC_ORGANIZATION: organization } = env;
	return issuer && clientId && clientSecret ? { issuer, clientId, clientSecret, organization } : null;
}

export type SsoFlow = { state: string; nonce: string; verifier: string };
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; userinfo_endpoint?: string };

const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomValue = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));
export const createSsoFlow = (): SsoFlow => ({ state: randomValue(), nonce: randomValue(), verifier: randomValue() });
export const serializeSsoFlow = (flow: SsoFlow) => `${flow.state}.${flow.nonce}.${flow.verifier}`;
export function parseSsoFlow(value: string | undefined): SsoFlow | null {
	const [state, nonce, verifier] = value?.split(".") ?? [];
	return state && nonce && verifier ? { state, nonce, verifier } : null;
}

async function discover(config: SsoConfig): Promise<Discovery> {
	const response = await fetch(`${config.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
	if (!response.ok) throw new Error(`OIDC discovery failed (${response.status})`);
	const discovery = (await response.json()) as Discovery;
	if (discovery.issuer !== config.issuer) throw new Error("OIDC discovery issuer does not match OIDC_ISSUER");
	return discovery;
}

export async function authorizationUrl(config: SsoConfig, flow: SsoFlow, redirectUri: string): Promise<string> {
	const url = new URL((await discover(config)).authorization_endpoint);
	const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(flow.verifier));
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: redirectUri,
		// The second scope is Logto's, and only asked for when the tenant is tied to an organization.
		scope: config.organization ? "openid profile email urn:logto:scope:organizations" : "openid profile email",
		state: flow.state,
		nonce: flow.nonce,
		code_challenge: base64Url(new Uint8Array(challenge)),
		code_challenge_method: "S256",
	}).toString();
	return url.toString();
}

export const inOrganization = (claims: Record<string, unknown> | null | undefined, organization: string) =>
	Array.isArray(claims?.organizations) && claims.organizations.includes(organization);

/** Redeems the code and returns the claims of a fully verified ID token, filled in from userinfo if needed. */
export async function redeemCode(config: SsoConfig, flow: SsoFlow, code: string, redirectUri: string): Promise<JWTPayload> {
	const discovery = await discover(config);
	// client_secret_basic: both parts are form-encoded before base64 (RFC 6749 section 2.3.1).
	const credentials = btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`);
	const response = await fetch(discovery.token_endpoint, {
		method: "POST",
		headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: flow.verifier }),
	});
	if (!response.ok) throw new Error(`OIDC token exchange failed (${response.status})`);
	const { id_token: idToken, access_token: accessToken } = (await response.json()) as { id_token?: string; access_token?: string };
	if (!idToken) throw new Error("OIDC token response has no ID token");
	const { payload } = await jwtVerify(idToken, createRemoteJWKSet(new URL(discovery.jwks_uri)), {
		issuer: config.issuer,
		audience: config.clientId,
		requiredClaims: ["sub", "exp", "iat", "nonce"],
	});
	if (payload.nonce !== flow.nonce) throw new Error("OIDC nonce mismatch");
	const missing = typeof payload.email !== "string" || (config.organization && !Array.isArray(payload.organizations));
	if (!missing || !accessToken || !discovery.userinfo_endpoint) return payload;
	const info = await fetch(discovery.userinfo_endpoint, { headers: { Authorization: `Bearer ${accessToken}` } });
	const claims = info.ok ? ((await info.json()) as JWTPayload) : null;
	return claims && claims.sub === payload.sub ? { ...claims, ...payload } : payload;
}

/**
 * The account these claims sign in to. A verified address picks it once; from then on the provider's
 * subject must stay the same.
 */
export async function userForClaims(env: CloudflareEnv, config: SsoConfig, claims: JWTPayload): Promise<{ userId: string } | { error: SsoError }> {
	if (config.organization && !inOrganization(claims, config.organization)) return { error: "organization" };
	const issuer = config.issuer.replace(/\/+$/, "");
	const subject = String(claims.sub);
	const db = getDb(env);
	const [bound] = await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, issuer), eq(oidcIdentities.subject, subject))).limit(1);
	const email = typeof claims.email === "string" && claims.email_verified === true ? claims.email.toLowerCase() : null;
	if (!bound && !email) return { error: "no_account" };
	const [user] = await db.select().from(users).where(bound ? eq(users.id, bound.userId) : sql`lower(${users.email}) = ${email}`).limit(1);
	if (!user) return { error: "no_account" };
	if (user.disabled || user.deletedAt) return { error: "disabled" };
	// Single sign-on must not silently skip a second step this account asks for.
	if (user.requireSecondFactor) return { error: "second_factor" };
	if (!bound) {
		const [other] = await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, issuer), eq(oidcIdentities.userId, user.id))).limit(1);
		if (other) return { error: "no_account" };
		await db.insert(oidcIdentities).values({ issuer, subject, userId: user.id });
	}
	return { userId: user.id };
}
