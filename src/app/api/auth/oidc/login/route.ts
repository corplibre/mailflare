import { NextResponse } from "next/server";
import { expectedRequestOrigin } from "@/lib/auth/origin";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { authorizationUrl, createSsoFlow, getSsoConfig, serializeSsoFlow, SSO_CALLBACK_PATH, SSO_FLOW_COOKIE, SSO_PATH } from "@/lib/auth/sso";
import { getEnv } from "@/lib/cloudflare";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const env = getEnv();
	const config = getSsoConfig(env);
	if (!config) return NextResponse.json({ error: "Not found" }, { status: 404 });
	const origin = expectedRequestOrigin(request);
	if (!(await allowLoginAttempt(env, request))) return NextResponse.redirect(`${origin}/login?oidc_error=rate_limited`, 303);
	try {
		const flow = createSsoFlow();
		const response = NextResponse.redirect(await authorizationUrl(config, flow, `${origin}${SSO_CALLBACK_PATH}`), 303);
		response.headers.set("Cache-Control", "no-store");
		// Lax so the cookie comes back on the provider's top-level redirect. No Domain: this host only.
		response.cookies.set(SSO_FLOW_COOKIE, serializeSsoFlow(flow), {
			httpOnly: true,
			secure: process.env.NODE_ENV === "production",
			sameSite: "lax",
			path: SSO_PATH,
			maxAge: 600,
		});
		return response;
	} catch (error) {
		console.error("Could not start OIDC sign-in", error);
		return NextResponse.redirect(`${origin}/login?oidc_error=failed`, 303);
	}
}
