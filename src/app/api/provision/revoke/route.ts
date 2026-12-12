import { getEnv } from "@/lib/cloudflare";
import { preflight, provisionRoute } from "@/lib/rex/http";
import { ProvisionError, revokeByDeviceRef, type ProvisionEnv } from "@/lib/rex/provision";

export const OPTIONS = preflight;

/** Called by the MDM server when a device is unenrolled. */
export async function POST(request: Request) {
	const env: ProvisionEnv = getEnv();
	return provisionRoute(request, async ({ deviceRef }) => {
		const token = env.PROVISION_ADMIN_TOKEN;
		if (!token) throw new ProvisionError(404, "Provisioning is not configured");
		const given = new TextEncoder().encode(request.headers.get("Authorization") ?? "");
		const wanted = new TextEncoder().encode(`Bearer ${token}`);
		let different = given.length ^ wanted.length;
		for (let i = 0; i < wanted.length; i += 1) different |= wanted[i] ^ (given[i] ?? 0);
		if (different) throw new ProvisionError(401, "Unauthorized");
		if (!deviceRef) throw new ProvisionError(400, "Invalid request");
		return { revoked: await revokeByDeviceRef(env, deviceRef) };
	});
}
