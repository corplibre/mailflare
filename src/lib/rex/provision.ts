import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";
import { getDb } from "@/db";
import { apiKeys, users } from "@/db/schema";
import { deviceEnrollments, oidcIdentities } from "@/db/schema/rex";
import { createDeviceKey } from "@/lib/auth/device-keys";
import { inOrganization } from "@/lib/auth/sso";

/**
 * MDM-first sign-in: the IdP (Logto) authenticates the person during enrolment, this server verifies
 * that ID token itself and answers with a one-time code, and the mail UI trades the code for a
 * `jmap` device key. No account is ever created here.
 */
export type ProvisionEnv = CloudflareEnv & { OIDC_AUDIENCE?: string; PROVISION_ADMIN_TOKEN?: string };

const CODE_LIFETIME_MS = 10 * 60 * 1000;

export class ProvisionError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type IdClaims = { iss: string; sub: string; email: string; emailVerified: boolean };

export async function verifyIdToken(env: ProvisionEnv, idToken: string, jwks?: Parameters<typeof createLocalJWKSet>[0]): Promise<IdClaims> {
	const issuer = env.OIDC_ISSUER?.trim().replace(/\/+$/, "");
	const audience = env.OIDC_AUDIENCE?.split(",").map((item) => item.trim()).filter(Boolean);
	if (!issuer || !audience?.length) throw new ProvisionError(404, "Provisioning is not configured");
	const keys = jwks ? createLocalJWKSet(jwks) : createRemoteJWKSet(new URL(`${issuer}/jwks`));
	try {
		const { payload } = await jwtVerify(idToken, keys, { issuer, audience, requiredClaims: ["sub", "exp", "iat"], maxTokenAge: "10m" });
		// A tenant tied to an organization takes only its members (the client has to ask for the organizations scope).
		if (env.OIDC_ORGANIZATION && !inOrganization(payload, env.OIDC_ORGANIZATION)) throw new Error("not a member");
		return { iss: issuer, sub: String(payload.sub), email: String(payload.email ?? "").toLowerCase(), emailVerified: payload.email_verified === true };
	} catch {
		throw new ProvisionError(401, "The sign-in token was refused");
	}
}

/** Verified e-mail picks an existing account once; afterwards the IdP subject must stay the same. */
export async function createEnrollment(env: ProvisionEnv, claims: IdClaims, deviceRef: string, deviceName: string): Promise<{ code: string; email: string }> {
	if (!claims.emailVerified || !claims.email) throw new ProvisionError(403, "A verified e-mail address is required");
	const db = getDb(env);
	const [bound] = await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, claims.iss), eq(oidcIdentities.subject, claims.sub))).limit(1);
	const [user] = await db.select().from(users).where(bound ? eq(users.id, bound.userId) : eq(users.email, claims.email)).limit(1);
	if (!user || user.disabled || user.deletedAt) throw new ProvisionError(403, "No active account for this sign-in");
	// On a tenant, a device key would be a way around the second step the account asks for.
	if (env.MAILFLARE_TENANT && typeof env.MAILFLARE_TENANT === "object" && user.requireSecondFactor) throw new ProvisionError(403, "This account requires a second step");
	if (!bound) {
		const [other] = await db.select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, claims.iss), eq(oidcIdentities.userId, user.id))).limit(1);
		if (other) throw new ProvisionError(403, "This account is linked to a different sign-in");
		await db.insert(oidcIdentities).values({ issuer: claims.iss, subject: claims.sub, userId: user.id });
	}
	const code = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
	await db.insert(deviceEnrollments).values({ codeSha256: await sha256Hex(code), userId: user.id, deviceRef, deviceName, expiresAt: Date.now() + CODE_LIFETIME_MS });
	return { code, email: user.email };
}

export async function redeemEnrollment(env: ProvisionEnv, code: string): Promise<{ key: string; email: string }> {
	const db = getDb(env);
	const codeSha256 = await sha256Hex(code);
	// One statement claims the code, so two redemptions cannot both succeed.
	const [claim] = await db.update(deviceEnrollments).set({ usedAt: Date.now() })
		.where(and(eq(deviceEnrollments.codeSha256, codeSha256), isNull(deviceEnrollments.usedAt), gt(deviceEnrollments.expiresAt, Date.now())))
		.returning();
	if (!claim) throw new ProvisionError(401, "This enrolment code is not valid");
	const [user] = await db.select().from(users).where(eq(users.id, claim.userId)).limit(1);
	if (!user || user.disabled || user.deletedAt) throw new ProvisionError(403, "No active account for this sign-in");
	// One key per enrolled device.
	await revokeByDeviceRef(env, claim.deviceRef, codeSha256);
	const device = await createDeviceKey(env, user.id, claim.deviceName);
	await db.update(deviceEnrollments).set({ apiKeyId: device.id }).where(eq(deviceEnrollments.codeSha256, codeSha256));
	return { key: device.key, email: user.email };
}

/** MDM unenrolment: delete the device's keys (their push subscriptions cascade) and pending codes. */
export async function revokeByDeviceRef(env: ProvisionEnv, deviceRef: string, keepCode?: string): Promise<number> {
	const db = getDb(env);
	const rows = (await db.select().from(deviceEnrollments).where(eq(deviceEnrollments.deviceRef, deviceRef))).filter((row) => row.codeSha256 !== keepCode);
	if (!rows.length) return 0;
	const keyIds = rows.map((row) => row.apiKeyId).filter((id): id is string => !!id);
	const removed = keyIds.length ? await db.delete(apiKeys).where(and(inArray(apiKeys.id, keyIds), eq(apiKeys.kind, "device"))).returning({ id: apiKeys.id }) : [];
	await db.delete(deviceEnrollments).where(inArray(deviceEnrollments.codeSha256, rows.map((row) => row.codeSha256)));
	return removed.length;
}

/** Disabling an account ends its device keys for good, so enabling it again does not revive them. */
export async function revokeDeviceKeysOfUser(env: ProvisionEnv, userId: string): Promise<void> {
	const db = getDb(env);
	await db.delete(apiKeys).where(and(eq(apiKeys.userId, userId), eq(apiKeys.kind, "device")));
	await db.delete(deviceEnrollments).where(eq(deviceEnrollments.userId, userId));
}
