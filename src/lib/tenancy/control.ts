import type { Tenant } from "./types";

type Row = { id: string; host: string; name: string; status: Tenant["status"]; admin_email: string; admin_name: string | null; admin_password_hash: string | null; settings: string; domains: string | null };

const SELECT = "SELECT t.*, (SELECT group_concat(d.domain) FROM tenant_domains d WHERE d.tenant_id = t.id) AS domains FROM tenants t";

/** Per isolate, so a suspension or a domain change takes up to this long to reach every isolate. */
const TTL_MS = 15_000;
const cache = new Map<string, { until: number; tenant: Tenant | null }>();

export function clearTenantCache() {
	cache.clear();
}

function toTenant(row: Row): Tenant {
	let settings: Record<string, string> = {};
	try {
		settings = JSON.parse(row.settings) as Record<string, string>;
	} catch {
		console.warn(`[tenant] ${row.id}: settings are not JSON`);
	}
	return {
		id: row.id, host: row.host, name: row.name, status: row.status, adminEmail: row.admin_email, adminName: row.admin_name,
		adminPasswordHash: row.admin_password_hash, settings, domains: row.domains ? row.domains.split(",") : [],
	};
}

async function lookup(control: D1Database, key: string, where: string, value: string): Promise<Tenant | null> {
	const cached = cache.get(key);
	if (cached && cached.until > Date.now()) return cached.tenant;
	const row = await control.prepare(`${SELECT} WHERE ${where}`).bind(value).first<Row>();
	const tenant = row ? toTenant(row) : null;
	if (cache.size > 1000) cache.clear();
	cache.set(key, { until: Date.now() + TTL_MS, tenant });
	return tenant;
}

export const normalizeHost = (host: string) => host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

export const findTenantByHost = (control: D1Database, host: string) => lookup(control, `host:${normalizeHost(host)}`, "t.host = ?", normalizeHost(host));

export const findTenantById = (control: D1Database, id: string) => lookup(control, `id:${id}`, "t.id = ?", id);

export const findTenantByDomain = (control: D1Database, domain: string) =>
	lookup(control, `domain:${domain}`, "t.id = (SELECT tenant_id FROM tenant_domains WHERE domain = ?)", domain);

export async function listTenants(control: D1Database): Promise<Tenant[]> {
	const { results } = await control.prepare(`${SELECT} ORDER BY t.created_at`).all<Row>();
	return results.map(toTenant);
}
