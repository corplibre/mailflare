import { getTenantEnv } from "./context";

/**
 * Whether this code is serving a tenant of a multi-tenant deployment, where every licensed feature is on
 * without a key (the operator's decision; a single-tenant install is gated as before).
 *
 * Read from the request's tenant context, which only worker.tenant.ts sets: no variable or database row of a
 * single-tenant install can switch it on, and nothing is stored that an export could carry elsewhere.
 */
export function isTenantDeployment(): boolean {
	return !!getTenantEnv()?.MAILFLARE_TENANT;
}
