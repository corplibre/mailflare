/**
 * What the operator owns in a multi-tenant deployment: first-run setup (the operator creates the first
 * administrator), updates and migrations (one deploy upgrades every tenant), seeding, and backup restore
 * (a restored file could bring in domains the tenant was never assigned). Licence keys have nothing to do here:
 * a tenant has every licensed feature (licence.ts).
 */
const BLOCKED_API = ["/api/setup", "/api/auth/register", "/api/seed", "/api/backups", "/api/admin/update", "/api/admin/migrations", "/api/licenses/activate", "/api/licenses/validate", "/api/licenses/deactivate"];
const BLOCKED_PAGES = ["/setup", "/register", "/onboarding", "/backups", "/licenses"];

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** Compare what the router will see: decoded, lower case, single slashes. */
function canonicalPath(pathname: string): string | null {
	try {
		return decodeURIComponent(pathname).toLowerCase().replace(/\/{2,}/g, "/");
	} catch {
		return null;
	}
}

export function managedRouteResponse(request: Request): Response | null {
	const url = new URL(request.url);
	// The router drops an `.rsc` suffix before matching, for API routes too.
	const path = canonicalPath(url.pathname)?.replace(/(\.rsc)+(?=\/?$)/, "") ?? null;
	if (path === null) return new Response("Bad request", { status: 400 });
	if (BLOCKED_API.some((prefix) => under(path, prefix))) return Response.json({ error: "Managed by the operator" }, { status: 403 });
	if (BLOCKED_PAGES.some((prefix) => under(path, prefix))) return Response.redirect(new URL("/login", url).toString(), 302);
	return null;
}
