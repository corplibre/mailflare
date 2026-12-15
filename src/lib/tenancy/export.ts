import { writeDatabaseBackup } from "@/lib/backups/export";
import { runWithTenantEnv } from "./context";
import { tenantEnv, type PlatformEnv } from "./index";
import { OPERATOR_PREFIX } from "./storage";
import type { Tenant } from "./types";

/**
 * The operator's copy of one tenant, for backups and for a customer who leaves:
 *   GET /tenants/:id/database        every table, in the format the app's own backup restore reads
 *   GET /tenants/:id/files?cursor=   the keys and sizes of its files
 *   GET /tenants/:id/files/<key>     one file (the key percent-encoded)
 * The database holds password and API key hashes and sessions: keep the copy as safe as the server.
 */
const DATABASE_KEY = `${OPERATOR_PREFIX}database.json`;

const download = (body: ReadableStream, size: number, type = "application/octet-stream") =>
	new Response(body, { headers: { "content-type": type, "content-length": String(size), "content-disposition": "attachment", "cache-control": "no-store" } });

export async function handleExportRequest(platform: PlatformEnv, tenant: Tenant, rest: string[], url: URL): Promise<Response> {
	const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
	// The raw bucket, not the tenant's: an export must work for a tenant whose storage is full.
	const prefix = `t/${tenant.id}/`;

	if (rest[0] === "database" && rest.length === 1) {
		const env = tenantEnv(platform, tenant);
		await runWithTenantEnv(env, () => writeDatabaseBackup(env.DB, platform.SHARED_BUCKET, prefix + DATABASE_KEY, []));
		const object = await platform.SHARED_BUCKET.get(prefix + DATABASE_KEY);
		return object ? download(object.body, object.size) : notFound();
	}

	if (rest[0] !== "files") return notFound();

	if (rest.length === 1) {
		const page = await platform.SHARED_BUCKET.list({ prefix, cursor: url.searchParams.get("cursor") ?? undefined, limit: 1000 });
		return Response.json({
			files: page.objects.map((object) => ({ key: object.key.slice(prefix.length), size: object.size })).filter((file) => file.key !== DATABASE_KEY),
			cursor: page.truncated ? page.cursor : null,
		});
	}

	let key: string;
	try {
		key = decodeURIComponent(rest.slice(1).join("/"));
	} catch {
		return notFound();
	}
	const object = await platform.SHARED_BUCKET.get(prefix + key);
	return object ? download(object.body, object.size, object.httpMetadata?.contentType) : notFound();
}
