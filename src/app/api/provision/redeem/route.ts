import { getEnv } from "@/lib/cloudflare";
import { allowDeviceLoginAttempt } from "@/lib/auth/rate-limit";
import { preflight, provisionRoute } from "@/lib/rex/http";
import { ProvisionError, redeemEnrollment } from "@/lib/rex/provision";

export const OPTIONS = preflight;

export async function POST(request: Request) {
	const env = getEnv();
	return provisionRoute(request, async ({ code }) => {
		if (!code) throw new ProvisionError(400, "Invalid request");
		if (!(await allowDeviceLoginAttempt(env, request))) throw new ProvisionError(429, "Too many attempts");
		const result = await redeemEnrollment(env, code);
		const origin = env.APP_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin;
		return { ...result, serverUrl: origin };
	});
}
