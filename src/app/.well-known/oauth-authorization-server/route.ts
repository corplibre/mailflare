import { getEnv } from "@/lib/cloudflare";
import { oauthMetadata, type OAuthMetadataEnv } from "@/lib/rex/oauth-metadata";

/** Authorization-server metadata for the native mail app; see src/lib/rex/oauth-metadata.ts. */
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Cache-Control": "public, max-age=300" };

export async function GET() {
	const doc = await oauthMetadata(getEnv() as OAuthMetadataEnv);
	if (!doc) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
	return new Response(JSON.stringify(doc), { headers: { ...CORS, "Content-Type": "application/json" } });
}

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
export const dynamic = "force-dynamic";
