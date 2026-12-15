/**
 * Which identity provider a tenant signs in with.
 *
 * One issuer for every tenant is the default (the platform's OIDC_ISSUER and client); tenants are told apart
 * by the organization claim and by their own API resource. A tenant can be moved to an issuer of its own by
 * setting OIDC_ISSUER and a client for it.
 */
export type SsoPlatform = { OIDC_ISSUER?: string; OIDC_CLIENT_ID?: string; OIDC_CLIENT_SECRET?: string };

const trimmed = (value: string | undefined) => value?.trim() || undefined;
const issuerKey = (value: string | undefined) => value?.replace(/\/+$/, "");

export function tenantSsoEnv(platform: SsoPlatform, settings: Partial<Record<string, string>>, host: string): Record<string, string> {
	const organization = trimmed(settings.OIDC_ORGANIZATION);
	const chosen = trimmed(settings.OIDC_ISSUER);
	// Nothing is inherited from the platform until the operator names the tenant's organization or issuer.
	if (!organization && !chosen) return {};
	const shared = trimmed(platform.OIDC_ISSUER);
	const issuer = chosen ?? shared;
	const onShared = issuerKey(issuer) === issuerKey(shared);
	// On the shared issuer the organization is what keeps everyone else out, so without it there is nothing.
	if (!issuer || (onShared && !organization)) return {};
	const env: Record<string, string> = { OIDC_ISSUER: issuer, OIDC_JMAP_AUDIENCE: trimmed(settings.OIDC_JMAP_AUDIENCE) ?? `https://${host}/jmap` };
	if (organization) env.OIDC_ORGANIZATION = organization;
	// The platform's secret only ever goes to the platform's issuer, and a client is never half of each.
	const own = trimmed(settings.OIDC_CLIENT_ID) || trimmed(settings.OIDC_CLIENT_SECRET);
	const client = own || !onShared ? settings : platform;
	const id = trimmed(client.OIDC_CLIENT_ID);
	const secret = trimmed(client.OIDC_CLIENT_SECRET);
	if (id && secret) {
		env.OIDC_CLIENT_ID = id;
		env.OIDC_CLIENT_SECRET = secret;
	}
	return env;
}
