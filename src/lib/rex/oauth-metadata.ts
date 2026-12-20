/**
 * OAuth 2.0 authorization-server metadata (RFC 8414) for native JMAP apps that sign in at the IdP themselves
 * (Libre Corp - Mail). Mailflare is not an authorization server: the document names the IdP's endpoints, and adds
 * what the app cannot know on its own, as non-standard `rex_native_*` members:
 *   rex_native_client_id     the IdP application registered for the native app (an IdP numbers its own clients)
 *   rex_native_redirect_uri  the redirect URI registered for it
 *   rex_native_resource      the API resource the app asks for, so access tokens are JWTs (only when OIDC_NATIVE_RESOURCE is set)
 * It answers only when OIDC_ISSUER and OIDC_NATIVE_CLIENT_ID are both set, so shipping this changes nothing until
 * an operator turns it on. Everything in it is public information.
 */
export type OAuthMetadataEnv = {
	OIDC_ISSUER?: string;
	OIDC_NATIVE_CLIENT_ID?: string;
	OIDC_NATIVE_REDIRECT_URI?: string;
	OIDC_NATIVE_RESOURCE?: string;
};

const DEFAULT_REDIRECT_URI = "bulwarkmobile://auth/callback";
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; doc: Record<string, unknown> | null }>();

/** The IdP's own discovery document, or null when it cannot be read (the caller falls back to the usual layout). */
async function issuerDocument(issuer: string, fetcher: typeof fetch): Promise<Record<string, unknown> | null> {
	const hit = cache.get(issuer);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.doc;
	let doc: Record<string, unknown> | null = null;
	try {
		const res = await fetcher(`${issuer}/.well-known/openid-configuration`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(4000) });
		if (res.ok) {
			const body = (await res.json()) as Record<string, unknown>;
			if (body && body.issuer === issuer && typeof body.authorization_endpoint === "string" && typeof body.token_endpoint === "string") doc = body;
		}
	} catch {
		doc = null;
	}
	cache.set(issuer, { at: Date.now(), doc });
	return doc;
}

export function clearOAuthMetadataCache() {
	cache.clear();
}

export async function oauthMetadata(env: OAuthMetadataEnv, fetcher: typeof fetch = fetch): Promise<Record<string, unknown> | null> {
	const issuer = env.OIDC_ISSUER?.trim().replace(/\/+$/, "");
	const clientId = env.OIDC_NATIVE_CLIENT_ID?.trim();
	if (!issuer || !clientId) return null;
	const doc = await issuerDocument(issuer, fetcher);
	const pick = (key: string, fallback: string) => (typeof doc?.[key] === "string" ? (doc[key] as string) : fallback);
	// Named only when an operator sets it: without a resource the IdP issues opaque tokens, which the server
	// checks at the issuer's /me (OIDC_ALLOW_OPAQUE), the same way it takes the portal's. With one, tokens are JWTs
	// checked for audience (OIDC_JMAP_AUDIENCE) and client (OIDC_ALLOWED_CLIENTS).
	const resource = env.OIDC_NATIVE_RESOURCE?.trim();
	return {
		issuer,
		authorization_endpoint: pick("authorization_endpoint", `${issuer}/auth`),
		token_endpoint: pick("token_endpoint", `${issuer}/token`),
		end_session_endpoint: pick("end_session_endpoint", `${issuer}/session/end`),
		jwks_uri: pick("jwks_uri", `${issuer}/jwks`),
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none"],
		scopes_supported: ["openid", "email", "profile", "offline_access"],
		rex_native_client_id: clientId,
		rex_native_redirect_uri: env.OIDC_NATIVE_REDIRECT_URI?.trim() || DEFAULT_REDIRECT_URI,
		...(resource ? { rex_native_resource: resource } : {}),
	};
}
