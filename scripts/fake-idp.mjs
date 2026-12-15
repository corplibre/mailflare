// A stand-in OpenID provider for tenant-e2e.mjs: discovery, keys, code exchange with PKCE, userinfo.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export async function startFakeIdp({ port, clientId, clientSecret }) {
	const issuer = `http://127.0.0.1:${port}/oidc`;
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };
	const codes = new Map();
	const accessTokens = new Map();
	const sign = (claims, audience) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test" })
		.setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(privateKey);
	const server = createServer(async (req, res) => {
		const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
		const path = new URL(req.url, issuer).pathname;
		if (path === "/oidc/.well-known/openid-configuration") return reply(200, { issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, userinfo_endpoint: `${issuer}/me` });
		if (path === "/oidc/jwks") return reply(200, { keys: [jwk] });
		if (path === "/oidc/me") {
			const claims = accessTokens.get(String(req.headers.authorization).replace(/^Bearer /, ""));
			return claims ? reply(200, claims) : reply(401, {});
		}
		if (path !== "/oidc/token") return reply(404, {});
		let body = "";
		for await (const chunk of req) body += chunk;
		const form = new URLSearchParams(body);
		if (req.headers.authorization !== `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`) return reply(401, {});
		const grant = codes.get(form.get("code"));
		codes.delete(form.get("code"));
		const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
		if (!grant || grant.redirectUri !== form.get("redirect_uri") || grant.challenge !== challenge) return reply(400, { error: "invalid_grant" });
		const accessToken = `opaque-${randomUUID()}`;
		accessTokens.set(accessToken, grant.claims);
		return reply(200, { access_token: accessToken, id_token: await sign({ ...grant.claims, nonce: grant.nonce }, clientId) });
	});
	await new Promise((done) => server.listen(port, "127.0.0.1", done));
	return {
		issuer,
		sign,
		/** What the provider's sign-in page does: turns an authorization request into a code for `claims`. */
		authorize(location, claims) {
			const request = new URL(location).searchParams;
			const code = randomUUID();
			codes.set(code, { claims, nonce: request.get("nonce"), redirectUri: request.get("redirect_uri"), challenge: request.get("code_challenge") });
			return { code, state: request.get("state"), request };
		},
		/** An access token and what userinfo says for it. */
		grant(token, claims) { accessTokens.set(token, claims); },
		close: () => server.close(),
	};
}
