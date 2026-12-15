// One bundle, so the check and the context it reads share a single AsyncLocalStorage.
export { isTenantDeployment } from "../src/lib/tenancy/licence";
export { runWithTenantEnv } from "../src/lib/tenancy/context";
