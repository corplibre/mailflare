import { getEnv } from "@/lib/cloudflare";
import { applyDirectoryPush, DirectoryPushError } from "@/lib/dav/directory";

type DirectoryEnv = CloudflareEnv & { DIRECTORY_INGEST_TOKEN?: string };

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

function tokenMatches(given: string, token: string): boolean {
	const a = new TextEncoder().encode(given);
	const b = new TextEncoder().encode(`Bearer ${token}`);
	let different = a.length ^ b.length;
	for (let i = 0; i < b.length; i += 1) different |= b[i] ^ (a[i] ?? 0);
	return different === 0;
}

/**
 * The ledger pushes the company directory here: the whole snapshot each time (`{ rev, organization, departments, entries }`).
 * It becomes the read-only CardDAV books of this tenant. Bearer `DIRECTORY_INGEST_TOKEN` (32 characters or more); without
 * it the route does not exist (404). The tenant is the one the request's host selects.
 */
export async function POST(request: Request) {
	const env: DirectoryEnv = getEnv();
	const token = env.DIRECTORY_INGEST_TOKEN?.trim();
	if (!token || token.length < 32) return reply(404, { error: "Not configured" });
	if (!tokenMatches(request.headers.get("Authorization") ?? "", token)) return reply(401, { error: "Unauthorized" });
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return reply(400, { error: "Invalid JSON" });
	}
	try {
		return reply(200, await applyDirectoryPush(env, body));
	} catch (error) {
		if (error instanceof DirectoryPushError) return reply(error.status, { error: error.message });
		throw error;
	}
}
