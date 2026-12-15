import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { completeLogin } from "@/lib/auth/login-response";
import { expectedRequestOrigin } from "@/lib/auth/origin";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { getSsoConfig, parseSsoFlow, redeemCode, SSO_CALLBACK_PATH, SSO_FLOW_COOKIE, SSO_PATH, userForClaims, type SsoError } from "@/lib/auth/sso";
import { getEnv } from "@/lib/cloudflare";

export const dynamic = "force-dynamic";

/** Every answer ends the flow: its state, nonce and verifier are single use. */
function finish(response: NextResponse) {
	// Appended by hand: response.cookies.set would rewrite the session's Set-Cookie headers.
	response.headers.append("Set-Cookie", `${SSO_FLOW_COOKIE}=; Path=${SSO_PATH}; Max-Age=0; HttpOnly; SameSite=Lax`);
	response.headers.set("Cache-Control", "no-store");
	return response;
}

export async function GET(request: Request) {
	const env = getEnv();
	const config = getSsoConfig(env);
	if (!config) return NextResponse.json({ error: "Not found" }, { status: 404 });
	const origin = expectedRequestOrigin(request);
	const params = new URL(request.url).searchParams;
	const flow = parseSsoFlow((await cookies()).get(SSO_FLOW_COOKIE)?.value);
	const fail = (reason: SsoError) => finish(NextResponse.redirect(`${origin}/login?oidc_error=${reason}`, 303));

	// The state ties this answer to the browser that started it (login CSRF).
	const code = params.get("code");
	if (!flow || params.get("state") !== flow.state || !code) return fail("failed");
	// Each accepted answer costs a request to the provider, which every tenant may share.
	if (!(await allowLoginAttempt(env, request))) return fail("rate_limited");

	try {
		const found = await userForClaims(env, config, await redeemCode(config, flow, code, `${origin}${SSO_CALLBACK_PATH}`));
		if ("error" in found) return fail(found.error);
		const login = await completeLogin(env, request, found.userId);
		const response = NextResponse.redirect(`${origin}/inbox`, 303);
		for (const cookie of login.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
		return finish(response);
	} catch (error) {
		console.error("OIDC sign-in failed", error);
		return fail("failed");
	}
}
