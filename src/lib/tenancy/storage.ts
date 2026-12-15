import type { PlatformEnv } from "./index";
import type { Tenant } from "./types";

/**
 * A tenant's storage allowance. R2 has no per-prefix quota, so the control database keeps a running total:
 * every write adds to it, and a scheduled scan of the prefix corrects it for deletions and overwrites.
 */
export const DEFAULT_STORAGE_LIMIT_MB = 10_240;
/** Files the operator writes under a tenant's prefix; they do not count against it. */
export const OPERATOR_PREFIX = "operator-export/";
const RESCAN_MS = 60 * 60_000;
const SCANS_PER_RUN = 5;

export class StorageFullError extends Error {
	constructor() {
		super("This workspace's storage is full");
		this.name = "StorageFullError";
	}
}

export function storageLimitBytes(tenant: Pick<Tenant, "settings">): number {
	const configured = Number(tenant.settings.STORAGE_LIMIT_MB ?? DEFAULT_STORAGE_LIMIT_MB);
	return (Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_STORAGE_LIMIT_MB) * 1024 * 1024;
}

export async function storageUsedBytes(control: D1Database, tenantId: string): Promise<number> {
	const row = await control.prepare("SELECT bytes FROM tenant_storage WHERE tenant_id = ?").bind(tenantId).first<{ bytes: number }>();
	return row?.bytes ?? 0;
}

/** Whether `incoming` more bytes still fit. A full tenant takes nothing, not even an empty object. */
export async function hasStorageRoom(control: D1Database, tenant: Tenant, incoming = 0): Promise<boolean> {
	const used = await storageUsedBytes(control, tenant.id);
	const limit = storageLimitBytes(tenant);
	return used < limit && used + incoming <= limit;
}

export async function addStorageBytes(control: D1Database, tenantId: string, bytes: number): Promise<void> {
	// measured_at 0 marks a total no scan has confirmed yet.
	await control.prepare("INSERT INTO tenant_storage (tenant_id, bytes, measured_at) VALUES (?, ?, 0) ON CONFLICT (tenant_id) DO UPDATE SET bytes = bytes + excluded.bytes").bind(tenantId, bytes).run();
}

export async function measureTenantStorage(platform: PlatformEnv, tenantId: string, now = Date.now()): Promise<number> {
	let bytes = await platform.TENANT_DB.getByName(tenantId).size();
	let cursor: string | undefined;
	do {
		const page = await platform.SHARED_BUCKET.list({ prefix: `t/${tenantId}/`, cursor, limit: 1000 });
		for (const object of page.objects) if (!object.key.startsWith(`t/${tenantId}/${OPERATOR_PREFIX}`)) bytes += object.size;
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	await platform.CONTROL.prepare("INSERT INTO tenant_storage (tenant_id, bytes, measured_at) VALUES (?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET bytes = excluded.bytes, measured_at = excluded.measured_at").bind(tenantId, bytes, now).run();
	return bytes;
}

/** Rescan the tenants measured longest ago, and any that is full, so deleting files frees room soon. */
export async function refreshStorageUsage(platform: PlatformEnv, tenants: Tenant[], now = Date.now()): Promise<void> {
	const { results } = await platform.CONTROL.prepare("SELECT tenant_id, bytes, measured_at FROM tenant_storage").all<{ tenant_id: string; bytes: number; measured_at: number }>();
	const usage = new Map(results.map((row) => [row.tenant_id, row]));
	const due = tenants
		.map((tenant) => ({ tenant, row: usage.get(tenant.id) }))
		.filter(({ tenant, row }) => !row || now - row.measured_at >= RESCAN_MS || row.bytes >= storageLimitBytes(tenant) * 0.9)
		.sort((a, b) => (a.row?.measured_at ?? 0) - (b.row?.measured_at ?? 0))
		.slice(0, SCANS_PER_RUN);
	for (const { tenant } of due) await measureTenantStorage(platform, tenant.id, now).catch((cause) => console.error(`[tenant] ${tenant.id} storage scan failed`, cause));
}
