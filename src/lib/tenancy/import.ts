import { restoreDatabaseRecords } from "@/lib/backups/export";
import { runWithTenantEnv } from "./context";
import { tenantEnv, type PlatformEnv } from "./index";
import { measureTenantStorage, OPERATOR_PREFIX } from "./storage";
import type { Tenant } from "./types";

/**
 * Loads an export back into a tenant (a new one, or one being recovered):
 *   PUT /tenants/:id/files/<key>   one file, the key percent-encoded
 *   POST /tenants/:id/database     replaces the whole database with database.json
 * The tenant must be suspended, so nothing writes while its data is being replaced. The database is refused
 * if it names a mail domain that is not assigned to this tenant: a document could otherwise claim another's.
 */
const error = (status: number, message: string) => Response.json({ error: message }, { status });

/** Domains the document would add to the tenant, or null when it is not a backup document. */
function documentDomains(content: ArrayBuffer): string[] | null {
	try {
		const document = JSON.parse(new TextDecoder().decode(content)) as { tables?: { domains?: unknown; domain_tracking_hosts?: unknown } };
		const domains = document.tables?.domains;
		if (!Array.isArray(domains)) return null;
		return domains.map((row) => String((row as { hostname?: unknown }).hostname ?? "").toLowerCase());
	} catch {
		return null;
	}
}

export async function handleImportRequest(platform: PlatformEnv, tenant: Tenant, rest: string[], request: Request): Promise<Response> {
	if (tenant.status !== "suspended") return error(409, "Suspend the tenant before importing into it");

	if (rest[0] === "database" && rest.length === 1 && request.method === "POST") {
		const content = await request.arrayBuffer();
		const domains = documentDomains(content);
		if (!domains) return error(400, "Not a database export");
		const foreign = domains.filter((domain) => !tenant.domains.includes(domain));
		if (foreign.length) return error(409, `Assign these domains to the tenant first: ${foreign.join(", ")}`);
		// Already accepted data: the allowance is measured afterwards, not enforced here.
		const env = tenantEnv(platform, tenant, { enforceStorage: false });
		try {
			await runWithTenantEnv(env, () => restoreDatabaseRecords(env.DB, content, { bucket: env.BUCKET }));
		} catch (cause) {
			return error(400, cause instanceof Error ? cause.message : "The import failed");
		}
		await measureTenantStorage(platform, tenant.id);
		return Response.json({ ok: true });
	}

	if (rest[0] === "files" && rest.length > 1 && request.method === "PUT") {
		let key: string;
		try {
			key = decodeURIComponent(rest.slice(1).join("/"));
		} catch {
			return error(400, "Bad file key");
		}
		if (!key || key.startsWith(OPERATOR_PREFIX)) return error(400, "Bad file key");
		const type = request.headers.get("content-type");
		// R2 needs the length up front; a request body with Content-Length provides it.
		await platform.SHARED_BUCKET.put(`t/${tenant.id}/${key}`, request.body, type ? { httpMetadata: { contentType: type } } : undefined);
		return Response.json({ ok: true });
	}

	return error(404, "Not found");
}
