import { getEnv } from "@/lib/cloudflare";
import { allowDeviceLoginAttempt } from "@/lib/auth/rate-limit";
import { preflight, provisionRoute } from "@/lib/rex/http";
import { createEnrollment, ProvisionError, verifyIdToken } from "@/lib/rex/provision";

export const OPTIONS = preflight;

export async function POST(request: Request) {
	const env = getEnv();
	return provisionRoute(request, async ({ idToken, deviceRef, deviceName }) => {
		if (!idToken || !deviceRef) throw new ProvisionError(400, "Invalid request");
		if (!(await allowDeviceLoginAttempt(env, request))) throw new ProvisionError(429, "Too many attempts");
		return createEnrollment(env, await verifyIdToken(env, idToken), deviceRef.slice(0, 200), (deviceName || "Managed device").slice(0, 100));
	});
}
