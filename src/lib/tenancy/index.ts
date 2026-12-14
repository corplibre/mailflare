import { openDatabaseFromExecutor } from "@/db/external";
import { tenantExecutor } from "./executor";
import { scopeBucket, scopeEmail, scopeNamespace, scopeQueue } from "./scope";
import type { Tenant } from "./types";
import type { TenantDb } from "./tenant-db";

/**
 * Multi-tenant mode: one deployment serves every tenant, told apart by hostname. Each tenant has its own
 * database (a Durable Object), its own prefix in the file bucket and its own assigned mail domains.
 */
export type PlatformEnv = Partial<CloudflareEnv> & {
	CONTROL: D1Database;
	TENANT_DB: DurableObjectNamespace<TenantDb>;
	SHARED_BUCKET: R2Bucket;
	SHARED_EMAIL?: SendEmail;
	OPERATOR_HOST?: string;
	OPERATOR_TOKEN?: string;
};

/** Platform bindings and values every tenant may use. Anything not listed here or below stays out of a tenant's env. */
const PLATFORM_KEYS = [
	"ASSETS", "IMAGES", "AI",
	"LOGIN_RATE_LIMIT", "DEVICE_LOGIN_RATE_LIMIT", "DAV_RATE_LIMIT", "DAV_WRITE_RATE_LIMIT", "AGENT_RATE_LIMIT",
	"TURNSTILE_SECRET_KEY", "NEXT_PUBLIC_TURNSTILE_SITE_KEY", "MCP_ENCRYPTION_KEY",
	"VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT",
	"APNS_TEAM_ID", "APNS_KEY_ID", "APNS_PRIVATE_KEY", "APNS_RELAY_URL",
	"SPAMHAUS_DQS_KEY", "ABUSECH_AUTH_KEY", "SPAM_DOMAIN_AGE_CHECK", "INBOUND_REQUIRE_SIGNED_HEADERS",
] as const;

/** Values that differ per tenant, stored with the tenant by the operator. */
export const TENANT_SETTING_KEYS = ["OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JMAP_AUDIENCE", "OIDC_ALLOWED_CLIENTS", "PROVISION_ADMIN_TOKEN"] as const;

export function tenantEnv(platform: PlatformEnv, tenant: Tenant): CloudflareEnv {
	const source = platform as unknown as Record<string, unknown>;
	const env: Record<string, unknown> = {};
	for (const key of PLATFORM_KEYS) if (source[key] !== undefined) env[key] = source[key];
	for (const key of TENANT_SETTING_KEYS) if (tenant.settings[key]) env[key] = tenant.settings[key];
	env.APP_URL = `https://${tenant.host}`;
	env.MAILFLARE_TENANT = { id: tenant.id, host: tenant.host, domains: tenant.domains };
	env.DB = openDatabaseFromExecutor(tenantExecutor(platform.TENANT_DB.getByName(tenant.id)), { dialect: "sqlite", driver: "do-sqlite" });
	env.BUCKET = scopeBucket(platform.SHARED_BUCKET, `t/${tenant.id}/`);
	if (platform.SHARED_EMAIL) env.EMAIL = scopeEmail(platform.SHARED_EMAIL, tenant.domains);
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
