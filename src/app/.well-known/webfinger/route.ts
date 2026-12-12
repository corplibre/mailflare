import { getEnv } from "@/lib/cloudflare";

/**
 * OIDC issuer discovery (RFC 7033 + OpenID Connect Discovery §2) for JMAP clients that sign in at the IdP
 * themselves, such as Twake Mail. Answers only when OIDC_ISSUER is set; the issuer is public information.
 */
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, OPTIONS", "Cache-Control": "no-store" };

export async function GET(request: Request) {
	const issuer = (getEnv() as { OIDC_ISSUER?: string }).OIDC_ISSUER?.trim().replace(/\/+$/, "");
	const resource = new URL(request.url).searchParams.get("resource");
	if (!issuer || !resource) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { ...CORS, "Content-Type": "application/json" } });
	return new Response(JSON.stringify({ subject: resource, links: [{ rel: "http://openid.net/specs/connect/1.0/issuer", href: issuer }] }), { headers: { ...CORS, "Content-Type": "application/jrd+json" } });
}

export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
export const dynamic = "force-dynamic";
