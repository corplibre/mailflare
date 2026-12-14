import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The env of the tenant serving the current request. `getEnv()` reads bindings from `cloudflare:workers`,
 * not from the env the entry point receives, so a tenant's bindings travel with the request itself.
 *
 * Tenancy design adapted from https://github.com/0xBEEBAD/mailflare (AGPL-3.0).
 */
const storage = new AsyncLocalStorage<CloudflareEnv>();

export function runWithTenantEnv<T>(env: CloudflareEnv, run: () => T): T {
	return storage.run(env, run);
}

export function getTenantEnv(): CloudflareEnv | undefined {
	return storage.getStore();
}
