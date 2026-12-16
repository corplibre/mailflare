import { openDatabaseFromExecutor } from "@/db/external";
import { tenantExecutor } from "./executor";
import { tenantSsoEnv, type SsoPlatform } from "./sso";
import { scopeBucket, scopeEmail, scopeNamespace, scopeQueue, scopeRateLimiter } from "./scope";
import { addStorageBytes, hasStorageRoom, recordPendingPart, settlePendingParts, StorageFullError } from "./storage";
import type { Tenant } from "./types";
import type { TenantDb } from "./tenant-db";

/**
 * Multi-tenant mode: one deployment serves every tenant, told apart by hostname. Each tenant has its own
 * database (a Durable Object), its own prefix in the file bucket and its own assigned mail domains.
 */
export type PlatformEnv = Partial<CloudflareEnv> & SsoPlatform & {
	CONTROL: D1Database;
	TENANT_DB: DurableObjectNamespace<TenantDb>;
	SHARED_BUCKET: R2Bucket;
	SHARED_EMAIL?: SendEmail;
	OPERATOR_HOST?: string;
	OPERATOR_TOKEN?: string;
	/** Seconds a suspended tenant's queued work waits between looks; the default is an hour. Tests shorten it. */
	HELD_DELAY_SECONDS?: string;
};

/** Platform bindings and values every tenant may use. Anything not listed here or below stays out of a tenant's env. */
const PLATFORM_KEYS = [
	"ASSETS", "IMAGES",
	"TURNSTILE_SECRET_KEY", "NEXT_PUBLIC_TURNSTILE_SITE_KEY", "MCP_ENCRYPTION_KEY",
	"VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "PUSH_RELAY_URLS",
	"APNS_TEAM_ID", "APNS_KEY_ID", "APNS_PRIVATE_KEY", "APNS_RELAY_URL",
	"SPAMHAUS_DQS_KEY", "ABUSECH_AUTH_KEY", "SPAM_DOMAIN_AGE_CHECK", "INBOUND_REQUIRE_SIGNED_HEADERS",
] as const;

const RATE_LIMITERS = ["LOGIN_RATE_LIMIT", "DEVICE_LOGIN_RATE_LIMIT", "DAV_RATE_LIMIT", "DAV_WRITE_RATE_LIMIT", "AGENT_RATE_LIMIT"] as const;

/** Values that differ per tenant, stored with the tenant by the operator. */
export const TENANT_SETTING_KEYS = ["OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JMAP_AUDIENCE", "OIDC_ALLOWED_CLIENTS", "OIDC_ORGANIZATION", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "PROVISION_ADMIN_TOKEN"] as const;

/** What the operator allows a tenant to use of the shared platform; stored with the settings, never put in the env. */
export const TENANT_LIMIT_KEYS = ["DAILY_RECIPIENT_LIMIT", "STORAGE_LIMIT_MB", "SHARED_AI"] as const;
const DEFAULT_DAILY_RECIPIENTS = 500;

async function reserveRecipients(control: D1Database, tenant: Tenant, recipients: number): Promise<boolean> {
	const configured = Number(tenant.settings.DAILY_RECIPIENT_LIMIT ?? DEFAULT_DAILY_RECIPIENTS);
	const limit = Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_DAILY_RECIPIENTS;
	if (recipients > limit) return false;
	// One statement, so concurrent sends cannot both take the last of the allowance.
	const row = await control.prepare(
		"INSERT INTO tenant_usage (tenant_id, day, recipients) VALUES (?, ?, ?) ON CONFLICT (tenant_id, day) DO UPDATE SET recipients = recipients + excluded.recipients WHERE recipients + excluded.recipients <= ? RETURNING recipients",
	).bind(tenant.id, new Date().toISOString().slice(0, 10), recipients, limit).first();
	return row !== null;
}

/**
 * `enforceStorage: false` is for work already accepted (received mail, queued jobs): refusing its writes
 * would lose it, so they are counted and never refused.
 */
export function tenantEnv(platform: PlatformEnv, tenant: Tenant, { enforceStorage = true, streamBytes = 0 } = {}): CloudflareEnv {
	const source = platform as unknown as Record<string, unknown>;
	const env: Record<string, unknown> = {};
	for (const key of PLATFORM_KEYS) if (source[key] !== undefined) env[key] = source[key];
	for (const key of TENANT_SETTING_KEYS) if (tenant.settings[key]) env[key] = tenant.settings[key];
	// Sign-in settings depend on each other, so they are resolved together (./sso.ts).
	for (const key of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_ORGANIZATION", "OIDC_JMAP_AUDIENCE"]) delete env[key];
	Object.assign(env, tenantSsoEnv(platform, tenant.settings, tenant.host));
	env.APP_URL = `https://${tenant.host}`;
	env.MAILFLARE_TENANT = { id: tenant.id, host: tenant.host, domains: tenant.domains };
	env.DB = openDatabaseFromExecutor(tenantExecutor(platform.TENANT_DB.getByName(tenant.id)), { dialect: "sqlite", driver: "do-sqlite" });
	env.BUCKET = scopeBucket(platform.SHARED_BUCKET, `t/${tenant.id}/`, {
		async require(incoming) {
			if (enforceStorage && !(await hasStorageRoom(platform.CONTROL, tenant, incoming))) throw new StorageFullError();
		},
		add: (bytes) => addStorageBytes(platform.CONTROL, tenant.id, bytes),
		part: (uploadId, part, bytes) => recordPendingPart(platform.CONTROL, tenant.id, uploadId, part, bytes),
		settle: (uploadId) => settlePendingParts(platform.CONTROL, tenant.id, uploadId),
	}, streamBytes);
	for (const name of RATE_LIMITERS) {
		const limiter = platform[name];
		if (limiter) env[name] = scopeRateLimiter(limiter, tenant.id);
	}
	if (platform.SHARED_EMAIL) env.EMAIL = scopeEmail(platform.SHARED_EMAIL, tenant.domains, (recipients) => reserveRecipients(platform.CONTROL, tenant, recipients));
	// Workers AI is billed to the operator, so a tenant gets it only when the operator says so.
	if (tenant.settings.SHARED_AI === "true" && platform.AI) env.AI = platform.AI;
	if (platform.REALTIME) env.REALTIME = scopeNamespace(platform.REALTIME as unknown as DurableObjectNamespace, tenant.id);
	for (const name of ["INBOUND_QUEUE", "OUTBOUND_QUEUE", "AGENT_QUEUE"] as const) {
		const queue = platform[name] as Queue | undefined;
		if (queue) env[name] = scopeQueue(queue, tenant.id);
	}
	return env as unknown as CloudflareEnv;
}

/** Delete a tenant's database and every object under its prefix. Safe to repeat after a partial failure. */
export async function destroyTenantData(platform: PlatformEnv, tenantId: string) {
	await platform.TENANT_DB.getByName(tenantId).destroy();
	let cursor: string | undefined;
	do {
		const page = await platform.SHARED_BUCKET.list({ prefix: `t/${tenantId}/`, cursor, limit: 1000 });
		if (page.objects.length) await platform.SHARED_BUCKET.delete(page.objects.map((object) => object.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}
