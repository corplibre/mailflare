import { z } from "zod";
import { hashPassword } from "@/lib/auth/password";
import { newId } from "@/lib/ids";
import { clearTenantCache, listTenants, normalizeHost } from "./control";
import { handleExportRequest } from "./export";
import { handleImportRequest } from "./import";
import { storageLimitBytes, storageUsedBytes } from "./storage";
import { destroyTenantData, TENANT_LIMIT_KEYS, TENANT_SETTING_KEYS, type PlatformEnv } from "./index";
import type { Tenant } from "./types";

/**
 * The operator's API, served only on OPERATOR_HOST with `Authorization: Bearer <OPERATOR_TOKEN>`:
 *   GET    /tenants
 *   POST   /tenants        {host, name, domains, adminEmail, adminPassword, adminName?, settings?}
 *   PATCH  /tenants/:id    {name?, status?: "active"|"suspended", domains?, settings?}
 *   DELETE /tenants/:id    (the tenant must be suspended first)
 *   GET    /tenants/:id/database, /tenants/:id/files[/<key>]   (see export.ts)
 *   POST   /tenants/:id/database, PUT /tenants/:id/files/<key> (see import.ts)
 */
const domain = z.string().trim().toLowerCase().regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/, "Not a domain name");
const settings = z.partialRecord(z.enum([...TENANT_SETTING_KEYS, ...TENANT_LIMIT_KEYS]), z.string().max(2000));

const createSchema = z.strictObject({
	host: domain,
	name: z.string().trim().min(1).max(100),
	domains: z.array(domain).min(1).max(100),
	adminEmail: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9.-]+$/, "Not an email address"),
	adminName: z.string().trim().max(100).optional(),
	adminPassword: z.string().min(12).max(200),
	settings: settings.optional(),
});

const updateSchema = z.strictObject({
	name: z.string().trim().min(1).max(100).optional(),
	status: z.enum(["active", "suspended"]).optional(),
	domains: z.array(domain).min(1).max(100).optional(),
	settings: settings.optional(),
});

const error = (status: number, message: string) => Response.json({ error: message }, { status });

async function authorized(request: Request, token: string): Promise<boolean> {
	const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
	const [given, expected] = await Promise.all([digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${token}`)]);
	return given.reduce((difference, byte, i) => difference | (byte ^ expected[i]), 0) === 0;
}

const view = ({ adminPasswordHash: _hash, settings: values, ...tenant }: Tenant) => ({ ...tenant, settingKeys: Object.keys(values) });

const domainRows = (control: D1Database, id: string, domains: string[]) =>
	[...new Set(domains)].map((name) => control.prepare("INSERT INTO tenant_domains (domain, tenant_id) VALUES (?, ?)").bind(name, id));

export async function handleOperatorRequest(request: Request, platform: PlatformEnv): Promise<Response> {
	const token = platform.OPERATOR_TOKEN?.trim();
	if (!token || token.length < 32) return error(503, "Set OPERATOR_TOKEN (32 characters or more)");
	if (!(await authorized(request, token))) return error(401, "Unauthorized");

	const control = platform.CONTROL;
	const url = new URL(request.url);
	const [, collection, id, ...rest] = url.pathname.split("/");
	if (collection !== "tenants") return error(404, "Not found");

	if (!id && request.method === "GET") {
		const tenants = await Promise.all((await listTenants(control)).map(async (tenant) => ({ ...view(tenant), storageBytes: await storageUsedBytes(control, tenant.id), storageLimitBytes: storageLimitBytes(tenant) })));
		return Response.json({ tenants });
	}

	if (!id && request.method === "POST") {
		const parsed = createSchema.safeParse(await request.json().catch(() => null));
		if (!parsed.success) return error(400, parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
		const input = parsed.data;
		if (!input.domains.includes(input.adminEmail.split("@")[1])) return error(400, "adminEmail must be on one of the tenant's domains");
		if (input.host === normalizeHost(platform.OPERATOR_HOST ?? "")) return error(409, "This host is the operator's");
		const tenantId = newId("tnt");
		try {
			// One batch: the tenant and its domains exist together or not at all.
			await control.batch([
				control.prepare("INSERT INTO tenants (id, host, name, admin_email, admin_name, admin_password_hash, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
					.bind(tenantId, input.host, input.name, input.adminEmail, input.adminName ?? null, hashPassword(input.adminPassword), JSON.stringify(input.settings ?? {}), Math.floor(Date.now() / 1000)),
				...domainRows(control, tenantId, input.domains),
			]);
		} catch (cause) {
			if (/unique|constraint/i.test(String(cause))) return error(409, "The host or a domain already belongs to a tenant");
			throw cause;
		}
		clearTenantCache();
		return Response.json({ id: tenantId }, { status: 201 });
	}

	const tenant = id ? (await listTenants(control)).find((candidate) => candidate.id === id) : undefined;
	if (!tenant) return error(404, "Not found");

	if (rest.length) {
		if (tenant.status === "deleting") return error(409, "This tenant is being deleted");
		console.log(`[operator] ${request.method} ${tenant.id}: ${rest[0]}`);
		return request.method === "GET" ? handleExportRequest(platform, tenant, rest, url) : handleImportRequest(platform, tenant, rest, request);
	}

	if (request.method === "PATCH") {
		if (tenant.status === "deleting") return error(409, "This tenant is being deleted");
		const parsed = updateSchema.safeParse(await request.json().catch(() => null));
		if (!parsed.success) return error(400, parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
		const input = parsed.data;
		try {
			await control.batch([
				control.prepare("UPDATE tenants SET name = ?, status = ?, settings = ? WHERE id = ?")
					.bind(input.name ?? tenant.name, input.status ?? tenant.status, JSON.stringify(input.settings ?? tenant.settings), tenant.id),
				...(input.domains ? [control.prepare("DELETE FROM tenant_domains WHERE tenant_id = ?").bind(tenant.id), ...domainRows(control, tenant.id, input.domains)] : []),
			]);
		} catch (cause) {
			if (/unique|constraint/i.test(String(cause))) return error(409, "A domain already belongs to another tenant");
			throw cause;
		}
		clearTenantCache();
		return Response.json({ ok: true });
	}

	if (request.method === "DELETE") {
		if (tenant.status === "active") return error(409, "Suspend the tenant before deleting it");
		await control.prepare("UPDATE tenants SET status = 'deleting' WHERE id = ?").bind(tenant.id).run();
		clearTenantCache();
		await destroyTenantData(platform, tenant.id);
		await control.batch([
			control.prepare("DELETE FROM tenant_domains WHERE tenant_id = ?").bind(tenant.id),
			control.prepare("DELETE FROM tenant_usage WHERE tenant_id = ?").bind(tenant.id),
			control.prepare("DELETE FROM tenant_storage WHERE tenant_id = ?").bind(tenant.id),
			control.prepare("DELETE FROM tenant_pending_parts WHERE tenant_id = ?").bind(tenant.id),
			control.prepare("DELETE FROM tenants WHERE id = ?").bind(tenant.id),
		]);
		clearTenantCache();
		return Response.json({ ok: true });
	}

	return error(405, "Method not allowed");
}
