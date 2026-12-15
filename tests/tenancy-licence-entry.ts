// One bundle, so the code under test and the tenant context it reads share a single AsyncLocalStorage.
export { isTenantDeployment } from "../src/lib/tenancy/licence";
export { runWithTenantEnv } from "../src/lib/tenancy/context";
export { forwardedMarker, isForwardedMarkerValid } from "../src/lib/email/account-forwarding";
