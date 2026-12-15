import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("rex-oidc-bearer", `export { authenticateApiRequest } from "./src/lib/api/key-auth.ts";`);

const ISSUER = "http://idp.test/oidc";
let counter = 0;
const token = () => `opaque-access-token-${++counter}-padding-padding`;
const request = (value) => new Request("http://localhost/jmap/session", { headers: { Authorization: `Bearer ${value}` } });

/** The issuer's userinfo endpoint, answered from a table of token -> claims. */
function idp(table) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push(String(url));
		const claims = table[String(init?.headers?.Authorization ?? "").slice(7)];
		return claims ? Response.json(claims) : new Response("{}", { status: 401 });
	};
	return { calls, restore: () => { globalThis.fetch = original; } };
}
async function fixture(t, over = {}) {
	const made = await newDatabase(t, sharedMailboxSeed("read_only"));
	Object.assign(made.env, { OIDC_ISSUER: ISSUER, OIDC_ALLOW_OPAQUE: "true", ...over });
	return made;
}

test("a verified e-mail picks the existing account once, then the subject is bound", async (t) => {
	const { env, sqlite } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "s1", email: "Delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	const auth = await app.authenticateApiRequest(env, request(a), "jmap");
	assert.equal(auth.userId, "delegate");
	assert.deepEqual(auth.scopes, ["jmap"]);
	assert.equal(sqlite.prepare("SELECT user_id FROM oidc_identities WHERE subject = 's1'").get().user_id, "delegate");
	assert.equal(stub.calls[0], `${ISSUER}/me`);
});

test("nothing is ever created, and an unverified or unknown e-mail is refused", async (t) => {
	const { env, sqlite } = await fixture(t);
	const [unverified, unknown] = [token(), token()];
	const stub = idp({ [unverified]: { sub: "s2", email: "delegate@example.com", email_verified: false }, [unknown]: { sub: "s3", email: "nobody@example.com", email_verified: true } });
	t.after(stub.restore);
	const before = sqlite.prepare("SELECT count(*) AS n FROM users").get().n;
	assert.equal(await app.authenticateApiRequest(env, request(unverified), "jmap"), null);
	assert.equal(await app.authenticateApiRequest(env, request(unknown), "jmap"), null);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM users").get().n, before);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM oidc_identities").get().n, 0);
});

test("a disabled account is refused at once, even for an already bound subject", async (t) => {
	const { env, sqlite } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "s4", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.ok(await app.authenticateApiRequest(env, request(a), "jmap"));
	sqlite.prepare("UPDATE users SET disabled = 1 WHERE id = 'delegate'").run();
	assert.equal(await app.authenticateApiRequest(env, request(a), "jmap"), null, "the answer is cached for a minute, the account check is not");
});

test("a subject already bound to one account cannot be pointed at another by changing the e-mail", async (t) => {
	const { env } = await fixture(t);
	const [first, second] = [token(), token()];
	const stub = idp({ [first]: { sub: "s5", email: "delegate@example.com", email_verified: true }, [second]: { sub: "s5", email: "author@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.equal((await app.authenticateApiRequest(env, request(first), "jmap")).userId, "delegate");
	assert.equal((await app.authenticateApiRequest(env, request(second), "jmap")).userId, "delegate");
});

test("an IdP token works for JMAP only, and only when an issuer is configured", async (t) => {
	const { env } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "s6", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.equal(await app.authenticateApiRequest(env, request(a), "dav"), null);
	assert.equal(await app.authenticateApiRequest(env, request(a)), null);
	assert.equal(stub.calls.length, 0, "no call to the issuer for other protocols");
	delete env.OIDC_ISSUER;
	assert.equal(await app.authenticateApiRequest(env, request(a), "jmap"), null);
	assert.equal(stub.calls.length, 0);
});

test("a token the issuer does not know is refused", async (t) => {
	const { env } = await fixture(t);
	const stub = idp({});
	t.after(stub.restore);
	assert.equal(await app.authenticateApiRequest(env, request(token()), "jmap"), null);
});

// --- JWT access tokens for an API resource (the production form) ---
import { SignJWT, exportJWK, generateKeyPair } from "jose";
const AUD = "https://mail.example.test/jmap";
async function signer(t) {
	const { publicKey, privateKey } = await generateKeyPair("ES256");
	const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
	const { setOidcJwksForTest } = await import("../src/lib/rex/oidc-bearer.ts").catch(() => ({}));
	return {
		jwks: { keys: [jwk] },
		sign: (claims, { aud = AUD, iss = ISSUER, exp = "5m" } = {}) => new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(privateKey),
	};
}
const jwtApp = await loadApp("rex-oidc-jwt", `export { authenticateApiRequest } from "./src/lib/api/key-auth.ts"; export { setOidcJwksForTest } from "./src/lib/rex/oidc-bearer.ts";`);
async function jwtFixture(t, over = {}) {
	const made = await jwtApp.newDatabase(t, sharedMailboxSeed("read_only"));
	Object.assign(made.env, { OIDC_ISSUER: ISSUER, OIDC_JMAP_AUDIENCE: AUD, ...over });
	const key = await signer(t);
	jwtApp.app.setOidcJwksForTest(key.jwks);
	t.after(() => jwtApp.app.setOidcJwksForTest(undefined));
	return { ...made, key };
}

test("JWT: a token for this service's audience is accepted; the first use binds the subject through userinfo", async (t) => {
	const { env, key, sqlite } = await jwtFixture(t);
	const jwt = await key.sign({ sub: "j1", client_id: "app-1" });
	const stub = idp({ [jwt]: { sub: "j1", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	const auth = await jwtApp.app.authenticateApiRequest(env, request(jwt), "jmap");
	assert.equal(auth.userId, "delegate");
	assert.equal(sqlite.prepare("SELECT user_id FROM oidc_identities WHERE subject = 'j1'").get().user_id, "delegate");
	const again = await key.sign({ sub: "j1", client_id: "app-1" }, { exp: "6m" });
	const quiet = idp({});
	t.after(quiet.restore);
	assert.equal((await jwtApp.app.authenticateApiRequest(env, request(again), "jmap")).userId, "delegate");
	assert.deepEqual(quiet.calls, [], "a bound subject needs no userinfo call");
});

test("JWT: a token issued for another audience (another application of the same IdP) is refused", async (t) => {
	const { env, key } = await jwtFixture(t);
	const other = await key.sign({ sub: "j2" }, { aud: "https://store-portal.example.test" });
	const stub = idp({ [other]: { sub: "j2", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.equal(await jwtApp.app.authenticateApiRequest(env, request(other), "jmap"), null);
	assert.deepEqual(stub.calls, []);
});

test("JWT: wrong issuer, expired token and a client outside OIDC_ALLOWED_CLIENTS are refused", async (t) => {
	const { env, key } = await jwtFixture(t, { OIDC_ALLOWED_CLIENTS: "app-1" });
	const stub = idp({});
	t.after(stub.restore);
	for (const bad of [await key.sign({ sub: "j3", client_id: "app-1" }, { iss: "http://evil.test/oidc" }), await key.sign({ sub: "j3", client_id: "app-1" }, { exp: "-1m" }), await key.sign({ sub: "j3", client_id: "app-2" })]) {
		assert.equal(await jwtApp.app.authenticateApiRequest(env, request(bad), "jmap"), null);
	}
});

test("JWT: without OIDC_JMAP_AUDIENCE no JWT is accepted, and opaque tokens need OIDC_ALLOW_OPAQUE", async (t) => {
	const { env, key } = await jwtFixture(t, { OIDC_JMAP_AUDIENCE: "", OIDC_ALLOW_OPAQUE: "" });
	const jwt = await key.sign({ sub: "j4" });
	const opaque = token();
	const stub = idp({ [jwt]: { sub: "j4", email: "delegate@example.com", email_verified: true }, [opaque]: { sub: "o1", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.equal(await jwtApp.app.authenticateApiRequest(env, request(jwt), "jmap"), null);
	assert.equal(await jwtApp.app.authenticateApiRequest(env, request(opaque), "jmap"), null);
	assert.deepEqual(stub.calls, [], "nothing reaches the IdP");
});

// --- Opaque tokens with introspection: the audience check an opaque token otherwise lacks ---
test("with introspection configured, an opaque token must be issued to an allowed client", async (t) => {
	const { env, sqlite } = await fixture(t, { OIDC_INTROSPECTION_CLIENT_ID: "checker", OIDC_INTROSPECTION_CLIENT_SECRET: "s3cret", OIDC_ALLOWED_CLIENTS: "portal" });
	const [ours, theirs, inactive] = [token(), token(), token()];
	const issued = { [ours]: { active: true, client_id: "portal" }, [theirs]: { active: true, client_id: "another-app" }, [inactive]: { active: false } };
	const claims = { sub: "i1", email: "delegate@example.com", email_verified: true };
	const original = globalThis.fetch;
	const seen = [];
	globalThis.fetch = async (url, init) => {
		if (!String(url).endsWith("/token/introspection")) return Response.json(claims);
		seen.push(init.headers.Authorization);
		return Response.json(issued[init.body.get("token")]);
	};
	t.after(() => { globalThis.fetch = original; });
	assert.equal(await app.authenticateApiRequest(env, request(theirs), "jmap"), null);
	assert.equal(await app.authenticateApiRequest(env, request(inactive), "jmap"), null);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM oidc_identities").get().n, 0);
	assert.equal((await app.authenticateApiRequest(env, request(ours), "jmap")).userId, "delegate");
	assert.equal(seen[0], `Basic ${Buffer.from("checker:s3cret").toString("base64")}`);
});

test("half-configured introspection refuses opaque tokens instead of skipping the check", async (t) => {
	for (const over of [{ OIDC_INTROSPECTION_CLIENT_ID: "checker", OIDC_ALLOWED_CLIENTS: "portal" }, { OIDC_INTROSPECTION_CLIENT_ID: "checker", OIDC_INTROSPECTION_CLIENT_SECRET: "s3cret" }]) {
		const { env } = await fixture(t, over);
		const a = token();
		const stub = idp({ [a]: { sub: "i2", email: "delegate@example.com", email_verified: true } });
		assert.equal(await app.authenticateApiRequest(env, request(a), "jmap"), null);
		assert.deepEqual(stub.calls, []);
		stub.restore();
	}
});

test("a tenant account that requires a second factor takes no provider token; single-tenant is unchanged", async (t) => {
	const { env, sqlite } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "f1", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	sqlite.prepare("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP', totp_enabled = 1, require_second_factor = 1 WHERE id = 'delegate'").run();
	assert.ok(await app.authenticateApiRequest(env, request(a), "jmap"));
	env.MAILFLARE_TENANT = { id: "t1", host: "mail.example.test", domains: ["example.com"] };
	assert.equal(await app.authenticateApiRequest(env, request(a), "jmap"), null);
});
